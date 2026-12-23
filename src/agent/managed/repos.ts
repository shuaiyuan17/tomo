/**
 * GitHub repositories for cloud tasks, from `managedAgents.repos`, each with
 * up to two fine-grained tokens in the keychain: a read-only one for the
 * session's `github_repository` resource (the git proxy clones with it; the
 * sandbox never holds it), and for a `write` repository a read-write one that
 * never leaves this machine, used by push_branch (Tomo commits on the task's
 * own branch `tomo/<id>-<slug>`) and open_pr. Neither token ever appears in a
 * brief, prompt, tool result, log line or this process's environment.
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { registerSecretValue, scrubKnownSecrets } from "../../credentials/redactor.js";
import { log } from "../../logger.js";
import type { ManagedRepoState } from "../subsessions/types.js";
import type { TaskToolDefinition } from "./tools.js";
import { repoKey, validBranchName, repoCredentialName, type ManagedRepoEntry } from "./repo-names.js";

export { repoCredentialName, repoKey, validBranchName, type ManagedRepoEntry } from "./repo-names.js";

/** A write task's own branch: tomo/<task id>-<slug of its title> (6 hex when the title has no latin words). */
export function pushBranchFor(taskId: string, title: string, nonce = randomBytes(3).toString("hex")): string {
  const slug = title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "");
  return `tomo/${taskId}-${slug || nonce}`;
}

// ---------------------------------------------------------------------------
// GitHub REST, with one token
// ---------------------------------------------------------------------------

export class GitHubError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface GitHubPull { number: number; url: string; head: string; base: string; headSha?: string }

/** One entry of a tree, one level deep. */
interface GitHubTreeEntry { name: string; mode: string; type: string; sha: string }

/** One file of a commit Tomo makes: new contents (base64), or deleted. */
export type TreeChange = { path: string; mode: "100644" | "100755"; blob: string } | { path: string; delete: true };

/** The few GitHub REST calls Tomo makes for a cloud task's repository. */
export interface GitHubApi {
  getRepo(repo: string): Promise<{ fullName: string; defaultBranch: string; archived: boolean }>;
  /** undefined: no such branch. */
  getBranch(repo: string, branch: string): Promise<{ sha: string } | undefined>;
  /**
   * Whether the token may write the repository's contents, found without
   * writing anything: creating a ref at an object that doesn't exist is
   * refused before validation (403) when it may not, after (422) when it may.
   */
  canPush(repo: string): Promise<boolean | undefined>;
  /** The tree sha of a commit. */
  commitTree(repo: string, sha: string): Promise<string>;
  /** A tree's entries, one level deep. */
  getTree(repo: string, sha: string): Promise<GitHubTreeEntry[]>;
  /** A blob from base64 content; its sha. */
  createBlob(repo: string, base64: string): Promise<string>;
  /** A tree: `base` with these changes; its sha. */
  createTree(repo: string, base: string, changes: TreeChange[]): Promise<string>;
  createCommit(repo: string, message: string, tree: string, parent: string): Promise<string>;
  /** Create the branch at a commit (fails if it exists). */
  createBranch(repo: string, branch: string, sha: string): Promise<void>;
  /** Move the branch to a commit, fast-forward only. */
  moveBranch(repo: string, branch: string, sha: string): Promise<void>;
  /** Pull requests (any state) from this head branch. */
  pullsFrom(repo: string, head: string): Promise<GitHubPull[]>;
  openPulls(repo: string, head: string): Promise<GitHubPull[]>;
  createPull(repo: string, pr: { title: string; body: string; head: string; base: string; draft?: boolean }): Promise<GitHubPull>;
}

const API = "https://api.github.com";
const TIMEOUT_MS = 30_000;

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
  const sha = (data: unknown): string => String((data as { sha?: unknown } | undefined)?.sha ?? "");
  const pull = (p: Record<string, unknown>): GitHubPull => ({
    number: Number(p.number),
    url: String(p.html_url),
    head: String((p.head as { ref?: unknown } | undefined)?.ref ?? ""),
    base: String((p.base as { ref?: unknown } | undefined)?.ref ?? ""),
    ...(typeof (p.head as { sha?: unknown } | undefined)?.sha === "string" ? { headSha: (p.head as { sha: string }).sha } : {}),
  });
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
      const d = data as { commit?: { sha?: unknown }; name?: unknown };
      // GitHub answers a renamed branch with the new one: not the branch asked for.
      if (typeof d.name === "string" && d.name !== branch) return undefined;
      return { sha: String(d.commit?.sha ?? "") };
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
    async commitTree(repo, commit) {
      const { status, data } = await call("GET", `/repos/${repo}/git/commits/${encodeURIComponent(commit)}`);
      if (status !== 200) return fail(status, data);
      return String((data as { tree?: { sha?: unknown } }).tree?.sha ?? "");
    },
    async getTree(repo, tree) {
      const { status, data } = await call("GET", `/repos/${repo}/git/trees/${encodeURIComponent(tree)}`);
      if (status !== 200) return fail(status, data);
      const d = data as { tree?: Array<Record<string, unknown>>; truncated?: boolean };
      if (d.truncated) throw new GitHubError(status, "a directory too large to read in one call");
      return (d.tree ?? []).map((e) => ({ name: String(e.path), mode: String(e.mode), type: String(e.type), sha: String(e.sha) }));
    },
    async createBlob(repo, base64) {
      const { status, data } = await call("POST", `/repos/${repo}/git/blobs`, { content: base64, encoding: "base64" });
      if (status !== 201) return fail(status, data);
      return sha(data);
    },
    async createTree(repo, base, changes) {
      const tree = changes.map((c) => ("delete" in c
        ? { path: c.path, mode: "100644", type: "blob", sha: null }
        : { path: c.path, mode: c.mode, type: "blob", sha: c.blob }));
      const { status, data } = await call("POST", `/repos/${repo}/git/trees`, { base_tree: base, tree });
      if (status !== 201) return fail(status, data);
      return sha(data);
    },
    async createCommit(repo, message, tree, parent) {
      const { status, data } = await call("POST", `/repos/${repo}/git/commits`, { message, tree, parents: [parent] });
      if (status !== 201) return fail(status, data);
      return sha(data);
    },
    async createBranch(repo, branch, commit) {
      const { status, data } = await call("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit });
      if (status !== 201) fail(status, data);
    },
    async moveBranch(repo, branch, commit) {
      const { status, data } = await call("PATCH", `/repos/${repo}/git/refs/heads/${branchPath(branch)}`, { sha: commit, force: false });
      if (status !== 200) fail(status, data);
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
// Spawn and mount: is this repository allowed, and are its tokens right?
// ---------------------------------------------------------------------------

export interface RepoDeps {
  /** The owner's list, keyed by lower-case owner/name. */
  repos(): Readonly<Record<string, ManagedRepoEntry>>;
  /** The token in the keychain under this name; null when there is none. */
  readToken(name: string): Promise<string | null>;
  /** Tests inject a fake; default: the real client. */
  github?(token: string): GitHubApi;
}

/** What task_spawn passes on for a repository (the record keeps it; the tokens stay in the keychain). */
export type RepoSpawn = Pick<ManagedRepoState, "name" | "access" | "checkout" | "baseSha" | "defaultBranch" | "readCredential" | "writeCredential">;

const patHowTo = (repo: string, kind: "read" | "write") => kind === "write"
  ? `a fine-grained personal access token with access to ${repo} alone, Contents: Read and write, and Pull requests: Read and write; expiry 30–90 days`
  : `a fine-grained personal access token with access to ${repo} alone and Contents: Read-only (nothing else); expiry 30–90 days`;

async function tokenFor(deps: RepoDeps, credential: string): Promise<{ token: string; gh: GitHubApi } | undefined> {
  const token = await deps.readToken(credential);
  if (!token) return undefined;
  registerSecretValue(token, credential);
  return { token, gh: (deps.github ?? createGitHubApi)(token) };
}

const hidden = (err: unknown) => err instanceof GitHubError && (err.status === 401 || err.status === 403 || err.status === 404);

/**
 * Check a repository a cloud task is to work on: on the list; its read-only
 * token in the keychain, able to see it, and unable to push (it goes to the
 * sandbox's git proxy); the checkout there (its commit is where the task
 * starts); and, for `write`, its read-and-write token in the keychain and
 * able to push. Never throws.
 */
export async function checkRepo(deps: RepoDeps, repo: string, branch?: string): Promise<{ ok: true; repo: RepoSpawn } | { ok: false; error: string }> {
  const listed = listedRepo(deps, repo, branch);
  if (!listed.ok) return listed;
  const { key, entry, readCredential, writeCredential } = listed;
  try {
    const r = await tokenFor(deps, readCredential);
    if (!r) return { ok: false, error: `there is no read-only GitHub token in the keychain under "${readCredential}". Ask the owner to store ${patHowTo(key, "read")}, with request_credential under that name` };
    const info = await r.gh.getRepo(key).catch((err: unknown) => { if (hidden(err)) return undefined; throw err; });
    if (!info) return { ok: false, error: `the token under "${readCredential}" can't see ${key} (wrong repository, expired, or without access to it). Ask the owner to store a new one: ${patHowTo(key, "read")}` };
    const checkout = branch ?? info.defaultBranch;
    const base = await r.gh.getBranch(key, checkout);
    if (!base?.sha) return { ok: false, error: `${info.fullName} has no branch "${checkout}"` };
    const readPushes = await r.gh.canPush(key);
    if (readPushes === undefined) return { ok: false, error: `Tomo couldn't tell whether the token under "${readCredential}" can push to ${info.fullName}. Try again in a minute` };
    if (readPushes) {
      return { ok: false, error: `the token under "${readCredential}" can push to ${info.fullName}. It goes to the cloud sandbox's git proxy, so it must be read-only: ask the owner to store ${patHowTo(key, "read")} there` };
    }
    if (entry.access === "write") {
      const refusal = await writeTokenRefusal(deps, key, info, writeCredential!);
      if (refusal) return { ok: false, error: refusal };
    }
    return {
      ok: true,
      repo: {
        name: info.fullName, access: entry.access, checkout, baseSha: base.sha, defaultBranch: info.defaultBranch, readCredential,
        ...(writeCredential ? { writeCredential } : {}),
      },
    };
  } catch (err) {
    return { ok: false, error: `Tomo couldn't check ${key} on GitHub: ${err instanceof Error ? scrubKnownSecrets(err.message) : "unknown error"}. Try again in a minute` };
  }
}

/** A repository on the owner's list, with the names its tokens are kept under. */
interface ListedRepo {
  ok: true;
  key: string;
  entry: ManagedRepoEntry;
  readCredential: string;
  /** For a `write` entry only. */
  writeCredential: string | undefined;
}

/** What the list says about `repo` and `branch`, before anything is asked of GitHub. */
function listedRepo(deps: RepoDeps, repo: string, branch: string | undefined): ListedRepo | { ok: false; error: string } {
  const key = repoKey(repo);
  if (!key) return { ok: false, error: `"${repo}" is not a GitHub repository name (owner/name)` };
  const entry = deps.repos()[key];
  if (!entry) {
    return { ok: false, error: `${key} is not on the cloud tasks' repository list. Add it to managedAgents.repos in the config ({"${key}": {"access": "read"}}, or "write" to let tasks commit to their own branch and open a pull request), and store its tokens` };
  }
  if (branch !== undefined && !validBranchName(branch)) return { ok: false, error: `"${branch}" is not a branch name Tomo accepts` };
  const readCredential = repoCredentialName(key, entry, "read");
  const writeCredential = entry.access === "write" ? repoCredentialName(key, entry, "write") : undefined;
  if (!readCredential || (entry.access === "write" && !writeCredential)) {
    return { ok: false, error: `${key}'s default credential names are too long: set readCredential${entry.access === "write" ? " and writeCredential" : ""} in managedAgents.repos["${key}"]` };
  }
  return { ok: true, key, entry, readCredential, writeCredential };
}

/** Why a `write` repository's read-and-write token will not do, or undefined when it can push. Throws what GitHub throws. */
async function writeTokenRefusal(deps: RepoDeps, key: string, info: { fullName: string; archived: boolean }, writeCredential: string): Promise<string | undefined> {
  if (info.archived) return `${info.fullName} is archived: nothing can be pushed to it`;
  const w = await tokenFor(deps, writeCredential);
  if (!w) return `there is no read-and-write GitHub token in the keychain under "${writeCredential}". Ask the owner to store ${patHowTo(key, "write")}, with request_credential under that name`;
  const seen = await w.gh.getRepo(key).catch((err: unknown) => { if (hidden(err)) return undefined; throw err; });
  if (!seen) return `the token under "${writeCredential}" can't see ${key}. Ask the owner to store a new one: ${patHowTo(key, "write")}`;
  const writePushes = await w.gh.canPush(key);
  if (writePushes === undefined) return `Tomo couldn't tell whether the token under "${writeCredential}" can push to ${info.fullName}. Try again in a minute`;
  if (!writePushes) return `the token under "${writeCredential}" can't push to ${info.fullName} (it needs Contents: Read and write). Ask the owner to store a new one: ${patHowTo(key, "write")}`;
  return undefined;
}

/**
 * The token to mount a task's repository with (its read-only one), checked
 * again right before the session is created: the repository still on the
 * list with the same access and credentials, and the token now in the
 * keychain still unable to push (it may have been replaced since spawn).
 */
export async function mountToken(deps: RepoDeps, repo: ManagedRepoState): Promise<{ ok: true; token: string } | { ok: false; error: string }> {
  const key = repoKey(repo.name);
  const entry = key ? deps.repos()[key] : undefined;
  if (!key || !entry) return { ok: false, error: `${repo.name} is no longer on the cloud tasks' repository list` };
  const sameWrite = repo.access === "write" ? repoCredentialName(key, entry, "write") === repo.writeCredential : true;
  if (entry.access !== repo.access || repoCredentialName(key, entry, "read") !== repo.readCredential || !sameWrite) {
    return { ok: false, error: `${repo.name}'s entry on the repository list changed since the task was spawned (access or credentials); spawn it again` };
  }
  const t = await tokenFor(deps, repo.readCredential);
  if (!t) return { ok: false, error: `no read-only GitHub token in the keychain under "${repo.readCredential}" for ${repo.name}` };
  const pushes = await t.gh.canPush(key);
  if (pushes === undefined) throw new Error(`couldn't tell whether the token under "${repo.readCredential}" can push to ${repo.name}`);
  if (pushes) return { ok: false, error: `the token under "${repo.readCredential}" can push to ${repo.name}; the sandbox gets only a read-only one. Store a read-only token there and spawn again` };
  return { ok: true, token: t.token };
}

/** The github_repository resource a session mounts the task's repository with: read-only token, at the task's starting commit. */
export function repoResource(repo: Pick<ManagedRepoState, "name" | "baseSha">, token: string) {
  return {
    type: "github_repository" as const,
    url: `https://github.com/${repo.name}`,
    authorization_token: token,
    checkout: { type: "commit" as const, sha: repo.baseSha },
  };
}

// ---------------------------------------------------------------------------
// push_branch, open_pr, and the repository's state for the report
// ---------------------------------------------------------------------------

export interface TaskRepoDeps extends RepoDeps {
  /** The task's repository, as its record keeps it. */
  repoOf(key: string): ManagedRepoState | undefined;
  /** Change the record's repository state (persisted before it returns). */
  updateRepo(key: string, patch: (repo: ManagedRepoState) => void): void;
}

const PUSH_LIMITS = { files: 200, bytes: 2_000_000, fileBytes: 1_000_000 } as const;
const MAX_PULLS = 3;

/** A path Tomo will write in a commit: relative, no `..`, no `.git`. */
export function validRepoPath(path: string): boolean {
  if (path.length === 0 || path.length > 400 || path.startsWith("/") || path.endsWith("/") || path.includes("\\") || path.includes("//")) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f]/.test(path)) return false;
  return !path.split("/").some((part) => part === "." || part === ".." || part.toLowerCase() === ".git");
}

/**
 * Where the task's branch is versus the record: `ours` (its last commit, or
 * one whose ref update Tomo started but never saw land), `absent`, or
 * `foreign` (never moved, no PR from it). The last MAX_KNOWN commits stay
 * known, since an update may land late; it cannot clobber (creating an
 * existing branch or moving it backward fails).
 */
type BranchState = { kind: "ours"; sha: string } | { kind: "absent" } | { kind: "foreign"; sha: string };

const MAX_KNOWN = 50;

async function branchState(deps: TaskRepoDeps, key: string, repo: ManagedRepoState, gh: GitHubApi): Promise<BranchState> {
  const current = await gh.getBranch(repo.name, repo.pushBranch!);
  if (!current) return { kind: "absent" };
  if (current.sha === repo.pushedSha) return { kind: "ours", sha: current.sha };
  if (repo.pushingShas?.includes(current.sha)) {
    deps.updateRepo(key, (r) => { r.pushedSha = current.sha; r.pushes = (r.pushes ?? 0) + 1; });
    return { kind: "ours", sha: current.sha };
  }
  return { kind: "foreign", sha: current.sha };
}

/** Refuse when the task's branch has been made the repository's default since. */
async function notDefault(gh: GitHubApi, repo: ManagedRepoState): Promise<string | undefined> {
  return (await gh.getRepo(repo.name)).defaultBranch === repo.pushBranch
    ? `${repo.pushBranch} is now ${repo.name}'s default branch. Tomo won't write to it; say so in your report.`
    : undefined;
}

/** What a path is in a tree: nothing, an entry, or under something that is not a directory. */
type PathEntry = { kind: "absent" } | { kind: "entry"; mode: string; type: string } | { kind: "blocked"; at: string };

/** Look paths up in a tree, one directory level at a time (only the directories on the way are read). */
async function lookUp(gh: GitHubApi, repo: string, root: string, paths: readonly string[]): Promise<Map<string, PathEntry>> {
  const dirs = new Map<string, Promise<Map<string, GitHubTreeEntry>>>();
  const list = (dir: string, sha: string) => {
    let p = dirs.get(dir);
    if (!p) { p = gh.getTree(repo, sha).then((entries) => new Map(entries.map((e) => [e.name, e]))); dirs.set(dir, p); }
    return p;
  };
  const out = new Map<string, PathEntry>();
  for (const path of paths) {
    const parts = path.split("/");
    let sha = root;
    let found: PathEntry | undefined;
    for (const [i, part] of parts.entries()) {
      if (found) break;
      const dir = parts.slice(0, i).join("/");
      const entry = (await list(dir, sha)).get(part);
      if (!entry) found = { kind: "absent" };
      else if (i === parts.length - 1) found = { kind: "entry", mode: entry.mode, type: entry.type };
      else if (entry.type !== "tree") found = { kind: "blocked", at: parts.slice(0, i + 1).join("/") };
      else sha = entry.sha;
    }
    out.set(path, found ?? { kind: "absent" });
  }
  return out;
}

const fileSchema = z.object({
  path: z.string().min(1).max(400).describe("Relative to the repository root, e.g. docs/README.md."),
  content: z.string().optional().describe("The file's whole new content. Omit with delete."),
  encoding: z.enum(["utf-8", "base64"]).optional().describe("Of content: utf-8 (default) or base64 (binary files)."),
  executable: z.boolean().optional().describe("Set the executable bit. Default: as the file already is (off for a new file)."),
  delete: z.boolean().optional().describe("Remove the file."),
});

/**
 * The push_branch custom tool of a write task: the task hands over the
 * files it changed, and Tomo commits them to the task's own branch with the
 * read-and-write token that never leaves this machine. Each call is one
 * commit, on top of the branch's last commit (the task's starting commit at
 * first). Nothing else is ever written, and never the default branch.
 */
export function pushBranchTool(deps: TaskRepoDeps, key: string): TaskToolDefinition {
  const fail = (text: string) => ({ content: [{ type: "text", text: `push_branch failed: ${text}` }], isError: true });
  const ok = (text: string) => ({ content: [{ type: "text", text }] });
  return {
    name: "push_branch",
    description: `Commit files to your own branch of the task's repository (git push does not work from the sandbox: its token is read-only). Send the whole new content of each changed file, or delete: true. Each call is one commit on your branch, starting from the commit you were checked out at. Regular files only (not symbolic links or submodules). At most ${PUSH_LIMITS.files} files and ${PUSH_LIMITS.bytes / 1_000_000} MB a call. Only when the start message says you may push.`,
    inputSchema: {
      message: z.string().min(1).max(5000).describe("The commit message."),
      files: z.array(fileSchema).min(1).max(PUSH_LIMITS.files),
    },
    handler: (async (args: { message: string; files: Array<z.infer<typeof fileSchema>> }) => {
      const repo = deps.repoOf(key);
      if (!repo || repo.access !== "write" || !repo.pushBranch || !repo.writeCredential) return fail("this task has no repository it may push to.");
      const seen = new Set<string>();
      const files: Array<{ path: string; base64: string; executable?: boolean } | { path: string; delete: true }> = [];
      let total = 0;
      for (const f of args.files) {
        if (!validRepoPath(f.path)) return fail(`"${f.path}" is not a path Tomo writes (relative to the repository root, no .. or .git).`);
        if (seen.has(f.path)) return fail(`${f.path} is listed twice.`);
        seen.add(f.path);
        if (f.delete) {
          if (f.content !== undefined) return fail(`${f.path}: give content or delete, not both.`);
          files.push({ path: f.path, delete: true });
          continue;
        }
        if (f.content === undefined) return fail(`${f.path}: no content (send the file's whole new content, or delete: true).`);
        const bytes = f.encoding === "base64" ? Buffer.from(f.content, "base64") : Buffer.from(f.content, "utf8");
        if (bytes.length > PUSH_LIMITS.fileBytes) return fail(`${f.path} is ${bytes.length} bytes; at most ${PUSH_LIMITS.fileBytes} a file.`);
        total += bytes.length;
        if (total > PUSH_LIMITS.bytes) return fail(`more than ${PUSH_LIMITS.bytes} bytes in one call. Split the change into several push_branch calls, or say in your report that it is too large.`);
        files.push({ path: f.path, base64: bytes.toString("base64"), ...(f.executable !== undefined ? { executable: f.executable } : {}) });
      }
      for (const path of seen) {
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i++) {
          const dir = parts.slice(0, i).join("/");
          if (seen.has(dir)) return fail(`${dir} and ${path} can't both be in one call (one is inside the other).`);
        }
      }
      try {
        const t = await tokenFor(deps, repo.writeCredential);
        if (!t) return fail("the repository's read-and-write token is no longer in the keychain. Say so in your report.");
        const branch = repo.pushBranch;
        // The task's branch may have been made the default since: then it is not the task's to write.
        const isDefault = await notDefault(t.gh, repo);
        if (isDefault) return fail(isDefault);
        const state = await branchState(deps, key, repo, t.gh);
        if (state.kind === "foreign") return fail(`${branch} is at ${state.sha.slice(0, 7)}, not at a commit this task made. Tomo won't overwrite it; say so in your report.`);
        const parent = state.kind === "ours" ? state.sha : (repo.pushedSha ?? repo.baseSha);
        const parentTree = await t.gh.commitTree(repo.name, parent);
        const entries = await lookUp(t.gh, repo.name, parentTree, [...seen]);
        const changes: TreeChange[] = [];
        for (const f of files) {
          const e = entries.get(f.path)!;
          if (e.kind === "entry" && e.type !== "blob") return fail(`${f.path} is a ${e.type === "tree" ? "directory" : "submodule"} there; push_branch only writes files.`);
          if (e.kind === "entry" && e.mode === "120000") return fail(`${f.path} is a symbolic link there; push_branch doesn't change those.`);
          if (e.kind === "blocked") return fail(`${f.path}: ${e.at} is a file there, not a directory.`);
          if ("delete" in f) {
            // Already gone (a retried call, say): nothing to delete.
            if (e.kind === "entry") changes.push(f);
            continue;
          }
          const executable = f.executable ?? (e.kind === "entry" && e.mode === "100755");
          changes.push({ path: f.path, mode: executable ? "100755" : "100644", blob: await t.gh.createBlob(repo.name, f.base64) });
        }
        const tree = changes.length > 0 ? await t.gh.createTree(repo.name, parentTree, changes) : parentTree;
        if (tree === parentTree) {
          if (state.kind === "ours") return ok(`Nothing to commit: ${branch} already has these contents (at ${parent.slice(0, 7)}).`);
          if (parent !== repo.baseSha) {
            // The task's branch was deleted; its last commit already has these contents.
            const again = await notDefault(t.gh, repo);
            if (again) return fail(again);
            await t.gh.createBranch(repo.name, branch, parent);
            return ok(`Nothing to commit: your last commit ${parent.slice(0, 7)} already has these contents. ${branch} had been deleted, so Tomo made it again there.`);
          }
          return ok(`Nothing to commit: the commit you started from (${parent.slice(0, 7)}) already has these contents, so ${branch} wasn't made.`);
        }
        const commit = await t.gh.createCommit(repo.name, args.message, tree, parent);
        // Written before the branch moves: if the answer is lost (a timeout, a restart), the branch found at it is the task's.
        deps.updateRepo(key, (r) => { r.pushingShas = [...(r.pushingShas ?? []), commit].slice(-MAX_KNOWN); });
        // Asked again as close to the write as it can be: GitHub can't make the two one step.
        const nowDefault = await notDefault(t.gh, repo);
        if (nowDefault) return fail(nowDefault);
        if (state.kind === "ours") await t.gh.moveBranch(repo.name, branch, commit);
        else await t.gh.createBranch(repo.name, branch, commit);
        deps.updateRepo(key, (r) => { r.pushedSha = commit; r.pushes = (r.pushes ?? 0) + 1; });
        log.info({ key, repo: repo.name, branch, commit, files: changes.length }, "Cloud task: committed to its branch");
        return ok(`Committed ${commit.slice(0, 7)} to ${branch} (${changes.length} file${changes.length === 1 ? "" : "s"} changed). Open the pull request with open_pr when it's ready.`);
      } catch (err) {
        return fail(err instanceof GitHubError ? `GitHub said: ${err.message} (HTTP ${err.status}).` : `${err instanceof Error ? scrubKnownSecrets(err.message) : "unknown error"}.`);
      }
    }) as TaskToolDefinition["handler"],
  };
}

/** The open_pr custom tool of a write task: a pull request from its own branch, at its own commit, opened by Tomo; never merged. */
export function openPrTool(deps: TaskRepoDeps, key: string): TaskToolDefinition {
  const fail = (text: string) => ({ content: [{ type: "text", text: `open_pr failed: ${text}` }], isError: true });
  return {
    name: "open_pr",
    description: "Open a pull request from your own branch (after push_branch) on the task's repository. Tomo opens it for you; nobody merges it but the owner. Only when the start message says you may push.",
    inputSchema: {
      title: z.string().min(1).max(256),
      body: z.string().max(20000).describe("What changed and why; how it was checked."),
      base: z.string().min(1).max(200).optional().describe("The branch to merge into. Default: the branch the repository was checked out from."),
      draft: z.boolean().optional(),
    },
    handler: (async (args: { title: string; body: string; base?: string; draft?: boolean }) => {
      const repo = deps.repoOf(key);
      if (!repo || repo.access !== "write" || !repo.pushBranch || !repo.writeCredential) return fail("this task has no repository it may push to.");
      const head = repo.pushBranch;
      const base = (args.base ?? repo.checkout).trim();
      if (!validBranchName(base) || base === head) return fail(`base must be another branch of ${repo.name}, such as ${repo.checkout}.`);
      if (!repo.pushedSha && !repo.pushingShas?.length) return fail("nothing has been committed to your branch yet: use push_branch first.");
      try {
        const t = await tokenFor(deps, repo.writeCredential);
        if (!t) return fail("the repository's read-and-write token is no longer in the keychain. Say so in your report.");
        // The head must hold the task's own commit, not whatever someone put there since.
        const state = await branchState(deps, key, repo, t.gh);
        if (state.kind === "foreign") return fail(`${head} is at ${state.sha.slice(0, 7)}, not at a commit this task made. Tomo won't open a pull request from it; say so in your report.`);
        if (state.kind === "absent") return fail(repo.pushedSha ? `${head} no longer exists on ${repo.name}. Use push_branch to make it again.` : `${head} isn't on ${repo.name}: your last push_branch didn't land. Use push_branch again.`);
        if (!(await t.gh.getBranch(repo.name, base))) return fail(`${repo.name} has no branch ${base}.`);
        // Asked again (a lost answer, a restart): the one already open is the answer.
        const existing = (await t.gh.openPulls(repo.name, head)).find((p) => p.base === base);
        if (!existing && (repo.pullRequests?.length ?? 0) >= MAX_PULLS) return fail(`this task has opened ${MAX_PULLS} pull requests already.`);
        // Looked at again right before the pull request is made (GitHub takes a branch name, not a commit, as its head).
        if (!existing && (await t.gh.getBranch(repo.name, head))?.sha !== state.sha) return fail(`${head} moved while the pull request was being opened. Tomo won't open one from someone else's commit; say so in your report.`);
        const pr = existing ?? await t.gh.createPull(repo.name, { title: args.title, body: args.body, head, base, ...(args.draft ? { draft: true } : {}) });
        deps.updateRepo(key, (r) => { const list = (r.pullRequests ??= []); if (!list.some((p) => p.number === pr.number)) list.push({ number: pr.number, url: pr.url, head: pr.head, base: pr.base }); });
        log.info({ key, repo: repo.name, pr: pr.number, head, base }, existing ? "Cloud task: pull request already open" : "Cloud task: pull request opened");
        const moved = pr.headSha && pr.headSha !== state.sha
          ? ` Its head is at ${pr.headSha.slice(0, 7)}, not at your commit ${state.sha.slice(0, 7)}: someone moved ${head}. Say so in your report.`
          : "";
        return { content: [{ type: "text", text: `${existing ? "Already open" : "Opened"}: #${pr.number} ${pr.url} (${head} → ${base}).${moved} Put the link in your report.` }] };
      } catch (err) {
        return fail(err instanceof GitHubError ? `GitHub said: ${err.message} (HTTP ${err.status}).` : `${err instanceof Error ? scrubKnownSecrets(err.message) : "unknown error"}.`);
      }
    }) as TaskToolDefinition["handler"],
  };
}

/**
 * What the report says about the repository, added by Tomo: where the
 * task's branch really is, and its pull requests (from GitHub too, so a PR
 * whose answer a restart lost is listed). Never throws.
 */
export async function repoSummary(deps: TaskRepoDeps, key: string, repo: ManagedRepoState): Promise<string> {
  const lines = [`[Tomo] Repository ${repo.name} (${repo.access === "write" ? "commits to its own branch allowed" : "read-only"}, started from ${repo.checkout} at ${repo.baseSha.slice(0, 7)}):`];
  if (repo.access !== "write" || !repo.pushBranch) return lines.join("\n");
  const branch = repo.pushBranch;
  const pulls = new Map((repo.pullRequests ?? []).map((p) => [p.number, p]));
  lines.push(await branchLine(deps, key, repo, branch));
  // By branch name, so a pull request whose answer was lost is listed even after its branch was deleted.
  const lookupFailure = await addPullsFromGitHub(deps, repo, branch, pulls);
  if (lookupFailure) lines.push(lookupFailure);
  for (const pr of [...pulls.values()].sort((a, b) => a.number - b.number)) lines.push(`- Pull request #${pr.number}: ${pr.url} (${pr.head} → ${pr.base})`);
  if (pulls.size === 0 && !lookupFailure) lines.push("- Pull requests: none");
  return lines.join("\n");
}

/** The report's line on where the task's branch is on GitHub, or what was recorded when GitHub can't be asked. */
async function branchLine(deps: TaskRepoDeps, key: string, repo: ManagedRepoState, branch: string): Promise<string> {
  try {
    const t = repo.writeCredential ? await tokenFor(deps, repo.writeCredential) : undefined;
    if (!t) throw new Error("its read-and-write token is no longer in the keychain");
    const state = await branchState(deps, key, repo, t.gh);
    const last = deps.repoOf(key)?.pushedSha ?? repo.pushedSha;
    const pending = repo.pushingShas?.at(-1);
    if (state.kind === "ours") return `- Branch: ${branch} (last commit ${state.sha.slice(0, 7)})`;
    if (state.kind === "foreign") return `- Branch: ${branch} is at ${state.sha.slice(0, 7)}, which is not a commit this task made${last ? ` (its last was ${last.slice(0, 7)})` : ""}`;
    if (last) return `- Branch: ${branch} no longer exists on GitHub (its last commit was ${last.slice(0, 7)})`;
    if (pending) return `- Branch: ${branch} isn't on GitHub: making it at ${pending.slice(0, 7)} didn't land (or hasn't yet)`;
    return `- Branch: nothing committed (${branch} not made)`;
  } catch (err) {
    const recorded = repo.pushedSha ? ` (last commit recorded: ${repo.pushedSha.slice(0, 7)})` : repo.pushingShas?.length ? "" : " (nothing committed, as far as Tomo knows)";
    return `- Branch: ${branch}${recorded}. Tomo couldn't check it on GitHub: ${err instanceof Error ? scrubKnownSecrets(err.message) : "unknown error"}`;
  }
}

/** Add to `pulls` the branch's pull requests GitHub has and it lacks; the report's line when they can't be looked up. */
async function addPullsFromGitHub(deps: TaskRepoDeps, repo: ManagedRepoState, branch: string, pulls: Map<number, GitHubPull>): Promise<string | undefined> {
  try {
    const t = repo.writeCredential ? await tokenFor(deps, repo.writeCredential) : undefined;
    if (!t) throw new Error("its read-and-write token is no longer in the keychain");
    for (const p of await t.gh.pullsFrom(repo.name, branch)) if (!pulls.has(p.number)) pulls.set(p.number, p);
    return undefined;
  } catch (err) {
    return `- Tomo couldn't look up its pull requests on GitHub: ${err instanceof Error ? scrubKnownSecrets(err.message) : "unknown error"}`;
  }
}

/**
 * A cloud task's custom tools: its task_* tools, with task_finish adding
 * what the repository holds to the report, then push_branch and open_pr
 * (both refused unless the task may push).
 */
export function withRepoTools(tools: readonly TaskToolDefinition[], key: string, deps: TaskRepoDeps): TaskToolDefinition[] {
  return [
    ...tools.map((t) => (t.name === "task_finish"
      ? withRepoSummary(t, async () => { const repo = deps.repoOf(key); return repo ? repoSummary(deps, key, repo) : undefined; })
      : t)),
    pushBranchTool(deps, key),
    openPrTool(deps, key),
  ];
}

/** task_finish with the repository's state added to the report (the tool is otherwise the same). */
function withRepoSummary(tool: TaskToolDefinition, summary: () => Promise<string | undefined>): TaskToolDefinition {
  return {
    ...tool,
    handler: (async (args: { report: string; owner_action?: string }, extra: unknown) => {
      const added = await summary().catch((err: unknown) => {
        log.warn({ err }, "Managed task: could not add the repository's state to its report");
        return undefined;
      });
      return tool.handler((added ? { ...args, report: `${args.report}\n\n${added}` } : args) as never, extra);
    }) as TaskToolDefinition["handler"],
  };
}
