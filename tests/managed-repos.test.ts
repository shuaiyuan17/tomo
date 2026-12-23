/**
 * Cloud tasks on a GitHub repository: the owner's list, two tokens per
 * writable repository (a read-only one for the sandbox's git proxy, a
 * read-and-write one that never leaves this machine), push_branch and
 * open_pr (the task's own branch only), and what the report says.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SUBSESSIONS } from "../src/config/subsessions.js";
import { log } from "../src/logger.js";
import { SubsessionService } from "../src/agent/subsessions/service.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import { ManagedBackend } from "../src/agent/managed/backend.js";
import { ManagedProvisioner } from "../src/agent/managed/provision.js";
import { createSdkManagedApi } from "../src/agent/managed/api.js";
import { customToolsFrom, type TaskToolDefinition } from "../src/agent/managed/tools.js";
import {
  checkRepo, createGitHubApi, GitHubError, mountToken, openPrTool, pushBranchFor, pushBranchTool, repoCredentialName, repoKey, repoSummary,
  validBranchName, validRepoPath, withRepoTools,
  type GitHubApi, type GitHubPull, type ManagedRepoEntry, type RepoDeps, type TaskRepoDeps, type TreeChange,
} from "../src/agent/managed/repos.js";
import { buildTaskOwnerTools, buildTaskSelfTools } from "../src/mcp/subsession-tools.js";
import type { ManagedRepoState } from "../src/agent/subsessions/types.js";
import { FakeManagedApi, type FakeSession } from "./helpers/fake-managed-api.js";
import { readTableFile } from "./helpers/subsession-table.js";
import { configLoader } from "./helpers/config-loader.js";
import type { ManagedEvent } from "../src/agent/managed/api.js";
import type { RuntimeToolResult } from "../src/runtime/types.js";

const READ = "github_pat_11READTOKEN0123456789_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV";
const WRITE = "github_pat_11WRITETOKEN012345678_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV";
const TOKENS = { "github-owner-repo-read": READ, "github-owner-repo-write": WRITE };
const sha = (s: string) => createHash("sha1").update(s).digest("hex");
const ROOT = sha("root");

type FakeFile = { blob: string; mode: string };

/**
 * GitHub with a small object store: blobs, trees (path → blob and mode; a
 * directory's tree is `<root>|<dir>`), commits, branches. It refuses what
 * GitHub refuses: deleting a path that isn't there, a non-fast-forward move.
 * `as(token)` is that token's view.
 */
class FakeGitHub {
  calls: string[] = [];
  visible = new Set([READ, WRITE]);
  push = new Map<string, boolean | undefined>([[READ, false], [WRITE, true]]);
  archived = false;
  defaultBranch = "main";
  blobs = new Map<string, string>();
  trees = new Map<string, Record<string, FakeFile>>();
  commits = new Map<string, { tree: string; parent?: string; message: string }>();
  branches = new Map<string, string>();
  pulls: GitHubPull[] = [];
  failCreatePull?: GitHubError;
  constructor(extra: Record<string, FakeFile> = {}) {
    this.commits.set(ROOT, { tree: this.tree({ "README.md": { blob: this.blob("hello\n"), mode: "100644" }, ...extra }), message: "init" });
    this.branches.set("main", ROOT);
    this.branches.set("dev", ROOT);
  }
  blob(content: string) { const s = sha(`blob:${content}`); this.blobs.set(s, content); return s; }
  tree(files: Record<string, FakeFile>) { const s = sha(`tree:${JSON.stringify(Object.entries(files).sort())}`); this.trees.set(s, { ...files }); return s; }
  head(branch: string) { return this.commits.get(this.branches.get(branch)!)!; }
  entriesAt(branch: string) { return this.trees.get(this.head(branch).tree)!; }
  filesAt(branch: string) { return Object.fromEntries(Object.entries(this.entriesAt(branch)).map(([p, f]) => [p, this.blobs.get(f.blob)])); }
  ancestors(commit: string) { const out: string[] = []; let c: string | undefined = commit; while (c) { out.push(c); c = this.commits.get(c)?.parent; } return out; }
  /** A commit on top of a branch's head, made by someone else; the branch moves to it. */
  someoneCommits(branch: string, files: Record<string, string>) {
    const tree = this.tree({ ...this.entriesAt(branch), ...Object.fromEntries(Object.entries(files).map(([p, c]) => [p, { blob: this.blob(c), mode: "100644" }])) });
    const c = sha(`someone:${branch}:${tree}`);
    this.commits.set(c, { tree, parent: this.branches.get(branch), message: "someone" });
    this.branches.set(branch, c);
    return c;
  }
  as(token: string): GitHubApi {
    const note = (c: string) => this.calls.push(`${token === WRITE ? "W" : "R"} ${c}`);
    return {
      getRepo: async (repo) => { note(`getRepo ${repo}`); if (!this.visible.has(token)) throw new GitHubError(404, "Not Found"); return { fullName: "Owner/Repo", defaultBranch: this.defaultBranch, archived: this.archived }; },
      getBranch: async (_r, b) => { note(`getBranch ${b}`); const s = this.branches.get(b); return s ? { sha: s } : undefined; },
      canPush: async () => { note("canPush"); return this.push.get(token); },
      commitTree: async (_r, c) => { note("commitTree"); const x = this.commits.get(c); if (!x) throw new GitHubError(404, "Not Found"); return x.tree; },
      getTree: async (_r, t) => {
        note("getTree");
        const [rootSha, dir] = t.split("|");
        const files = this.trees.get(rootSha);
        if (!files) throw new GitHubError(404, "Not Found");
        const prefix = dir ? `${dir}/` : "";
        const out = new Map<string, { name: string; mode: string; type: string; sha: string }>();
        for (const [path, f] of Object.entries(files)) {
          if (!path.startsWith(prefix)) continue;
          const rest = path.slice(prefix.length);
          const name = rest.split("/")[0];
          out.set(name, rest.includes("/")
            ? { name, mode: "040000", type: "tree", sha: `${rootSha}|${prefix}${name}` }
            : { name, mode: f.mode, type: f.mode === "160000" ? "commit" : "blob", sha: f.blob });
        }
        return [...out.values()];
      },
      createBlob: async (_r, b64) => { note("createBlob"); return this.blob(Buffer.from(b64, "base64").toString("utf8")); },
      createTree: async (_r, base, changes: TreeChange[]) => {
        note("createTree");
        const files = { ...this.trees.get(base)! };
        for (const c of changes) {
          if ("delete" in c) {
            if (!files[c.path]) throw new GitHubError(422, `GitHub::Error: path ${c.path} not found`);
            delete files[c.path];
          } else {
            files[c.path] = { blob: c.blob, mode: c.mode };
          }
        }
        return this.tree(files);
      },
      createCommit: async (_r, message, tree, parent) => { note("createCommit"); const s = sha(`commit:${tree}:${parent}:${message}:${this.commits.size}`); this.commits.set(s, { tree, parent, message }); return s; },
      createBranch: async (_r, b, s) => { note(`createBranch ${b}`); if (this.branches.has(b)) throw new GitHubError(422, "Reference already exists"); this.branches.set(b, s); },
      moveBranch: async (_r, b, s) => {
        note(`moveBranch ${b}`);
        const cur = this.branches.get(b);
        if (!cur) throw new GitHubError(422, "Reference does not exist");
        if (!this.ancestors(s).includes(cur)) throw new GitHubError(422, "Update is not a fast forward");
        this.branches.set(b, s);
      },
      pullsFrom: async (_r, head) => { note(`pullsFrom ${head}`); return this.pulls.filter((p) => p.head === head); },
      openPulls: async (_r, head) => { note(`openPulls ${head}`); return this.pulls.filter((p) => p.head === head); },
      createPull: async (_r, pr) => {
        note(`createPull ${pr.head}->${pr.base}`);
        if (this.failCreatePull) throw this.failCreatePull;
        const n = this.pulls.length + 7;
        const made = { number: n, url: `https://github.com/Owner/Repo/pull/${n}`, head: pr.head, base: pr.base };
        this.pulls.push(made);
        return made;
      },
    };
  }
}

function repoDeps(gh: FakeGitHub, repos: Record<string, ManagedRepoEntry>, tokens: Record<string, string> = { ...TOKENS }): RepoDeps {
  return { repos: () => repos, readToken: async (name) => tokens[name] ?? null, github: (token) => gh.as(token) };
}

describe("repository names", () => {
  it("keys owner/name case-insensitively, from a URL too, and refuses anything else", () => {
    expect(repoKey("Owner/Repo")).toBe("owner/repo");
    expect(repoKey("https://github.com/Owner/Repo.git")).toBe("owner/repo");
    for (const bad of ["owner", "owner/", "/repo", "a/b/c", "owner/..", "-x/repo", "owner/re po"]) expect(repoKey(bad)).toBeUndefined();
  });

  it("keeps the tokens under github-<owner>-<name>-read / -write unless the entry names them, and says when those names won't do", () => {
    expect(repoCredentialName("owner/my.repo", {}, "read")).toBe("github-owner-my.repo-read");
    expect(repoCredentialName("owner/repo", {}, "write")).toBe("github-owner-repo-write");
    expect(repoCredentialName("owner/repo", { readCredential: "r", writeCredential: "w" }, "write")).toBe("w");
    expect(repoCredentialName(`owner/${"r".repeat(55)}`, {}, "write")).toBeUndefined();
  });

  it("names a write task's branch from its id and title, and accepts ordinary branch names and repository paths only", () => {
    expect(pushBranchFor("s3", "Fix the README typo!")).toBe("tomo/s3-fix-the-readme-typo");
    expect(pushBranchFor("s3", "修一下错别字", "ab12cd")).toBe("tomo/s3-ab12cd");
    expect(pushBranchFor("s3", "x".repeat(50))).toBe(`tomo/s3-${"x".repeat(32)}`);
    for (const ok of ["main", "feature/x-1", "tomo/s3-ab12cd"]) expect(validBranchName(ok)).toBe(true);
    for (const bad of ["", "-x", "a..b", "a b", "x.lock", "a//b", "a/.b", "/a", "a/"]) expect(validBranchName(bad)).toBe(false);
    for (const ok of ["README.md", "docs/a b.md", ".github/workflows/ci.yml"]) expect(validRepoPath(ok)).toBe(true);
    for (const bad of ["", "/etc/passwd", "../x", "a/../b", ".git/config", "a/.GIT/x", "a//b", "a/", "a\\b", "a\nb", "./a"]) expect(validRepoPath(bad)).toBe(false);
  });
});

describe("managedAgents.repos in the config", () => {
  const { load } = configLoader("tomo-managed-repos-");
  it("reads each entry alone: read by default, write and credential names when given; a bad one is left out and reported", async () => {
    const { config, configIssues } = await load({
      managedAgents: {
        repos: {
          "Owner/Repo": { access: "write" },
          "owner/docs": {},
          "owner/named": { readCredential: "my-read", writeCredential: "my-write" },
          "not-a-repo": { access: "read" },
          "owner/bad": { access: "admin" },
          "owner/old": { access: "write", allowUnprotected: true },
        },
      },
    });
    expect(config.managedAgents.repos).toEqual({
      "owner/repo": { access: "write" },
      "owner/docs": { access: "read" },
      "owner/named": { access: "read", readCredential: "my-read", writeCredential: "my-write" },
    });
    const issues = configIssues.join("\n");
    for (const name of ["not-a-repo", "owner/bad", "owner/old"]) expect(issues).toContain(name);
  });

  it("is empty by default", async () => {
    expect((await load({})).config.managedAgents.repos).toEqual({});
  });
});

describe("checkRepo (task_spawn repo)", () => {
  it("refuses a repository that is not on the list, saying how to add it", async () => {
    expect(await checkRepo(repoDeps(new FakeGitHub(), {}), "owner/repo")).toMatchObject({ ok: false, error: expect.stringContaining("managedAgents.repos") });
  });

  it("refuses without the read-only token, saying its name and permissions", async () => {
    const r = await checkRepo(repoDeps(new FakeGitHub(), { "owner/repo": { access: "read" } }, {}), "Owner/Repo");
    const error = (r as { error: string }).error;
    expect(error).toContain('"github-owner-repo-read"');
    expect(error).toContain("Contents: Read-only (nothing else)");
    expect(error).toContain("request_credential");
  });

  it("refuses a read-only token that can see nothing, a missing branch, one that can push, or a push right it can't tell", async () => {
    const gh = new FakeGitHub();
    const deps = repoDeps(gh, { "owner/repo": { access: "read" } });
    gh.visible.delete(READ);
    expect(await checkRepo(deps, "owner/repo")).toMatchObject({ ok: false, error: expect.stringContaining("can't see") });
    gh.visible.add(READ);
    expect(await checkRepo(deps, "owner/repo", "nope")).toMatchObject({ ok: false, error: expect.stringContaining('no branch "nope"') });
    expect(await checkRepo(deps, "owner/repo", "a..b")).toMatchObject({ ok: false, error: expect.stringContaining("not a branch name") });
    gh.push.set(READ, true);
    expect(await checkRepo(deps, "owner/repo")).toMatchObject({ ok: false, error: expect.stringContaining("must be read-only") });
    gh.push.set(READ, undefined);
    expect(await checkRepo(deps, "owner/repo")).toMatchObject({ ok: false, error: expect.stringContaining("couldn't tell") });
    gh.push.set(READ, false);
    expect(await checkRepo(deps, "owner/repo", "dev")).toEqual({
      ok: true,
      repo: { name: "Owner/Repo", access: "read", checkout: "dev", baseSha: ROOT, defaultBranch: "main", readCredential: "github-owner-repo-read" },
    });
    // A read repository never touches a write token.
    expect(gh.calls.some((c) => c.startsWith("W "))).toBe(false);
  });

  it("a write repository also needs its read-and-write token, able to push", async () => {
    const gh = new FakeGitHub();
    const list = { "owner/repo": { access: "write" as const } };
    const noWrite = await checkRepo(repoDeps(gh, list, { "github-owner-repo-read": READ }), "owner/repo");
    expect((noWrite as { error: string }).error).toContain('"github-owner-repo-write"');
    expect((noWrite as { error: string }).error).toContain("Contents: Read and write, and Pull requests: Read and write");
    gh.push.set(WRITE, false);
    expect(await checkRepo(repoDeps(gh, list), "owner/repo")).toMatchObject({ ok: false, error: expect.stringContaining("can't push") });
    gh.push.set(WRITE, true);
    gh.archived = true;
    expect(await checkRepo(repoDeps(gh, list), "owner/repo")).toMatchObject({ ok: false, error: expect.stringContaining("archived") });
    gh.archived = false;
    expect(await checkRepo(repoDeps(gh, list), "owner/repo")).toEqual({
      ok: true,
      repo: { name: "Owner/Repo", access: "write", checkout: "main", baseSha: ROOT, defaultBranch: "main", readCredential: "github-owner-repo-read", writeCredential: "github-owner-repo-write" },
    });
  });
});

describe("checkRepo: every refusal, word for word", () => {
  const list = (entry: ManagedRepoEntry, key = "owner/repo") => ({ [key]: entry });
  /** `repoDeps` with one token's view of GitHub changed. */
  const withView = (gh: FakeGitHub, repos: Record<string, ManagedRepoEntry>, token: string, change: Partial<GitHubApi>): RepoDeps =>
    ({ ...repoDeps(gh, repos), github: (t) => (t === token ? { ...gh.as(t), ...change } : gh.as(t)) });
  const longKey = `owner/${"r".repeat(60)}`;

  it.each<[string, () => Promise<unknown>, unknown]>([
    ["not a repository name", () => checkRepo(repoDeps(new FakeGitHub(), {}), "owner"), '"owner" is not a GitHub repository name (owner/name)'],
    ["a read repository's default name too long", () => checkRepo(repoDeps(new FakeGitHub(), list({ access: "read" }, longKey)), longKey),
      `${longKey}'s default credential names are too long: set readCredential in managedAgents.repos["${longKey}"]`],
    ["a write repository's default names too long", () => checkRepo(repoDeps(new FakeGitHub(), list({ access: "write" }, longKey)), longKey),
      `${longKey}'s default credential names are too long: set readCredential and writeCredential in managedAgents.repos["${longKey}"]`],
    ["only the write name too long", () => checkRepo(repoDeps(new FakeGitHub(), list({ access: "write", readCredential: "r" }, longKey)), longKey),
      `${longKey}'s default credential names are too long: set readCredential and writeCredential in managedAgents.repos["${longKey}"]`],
    ["the read token's lookup fails", () => checkRepo(withView(new FakeGitHub(), list({ access: "read" }), READ, { getRepo: async () => { throw new GitHubError(500, "Server Error"); } }), "owner/repo"),
      "Tomo couldn't check owner/repo on GitHub: Server Error. Try again in a minute"],
    ["something not an Error thrown", () => checkRepo(withView(new FakeGitHub(), list({ access: "read" }), READ, { getBranch: async () => { throw "odd"; } }), "owner/repo"),
      "Tomo couldn't check owner/repo on GitHub: unknown error. Try again in a minute"],
    ["the write token sees nothing", () => { const gh = new FakeGitHub(); gh.visible.delete(WRITE); return checkRepo(repoDeps(gh, list({ access: "write" })), "owner/repo"); },
      expect.stringMatching(/^the token under "github-owner-repo-write" can't see owner\/repo\. Ask the owner to store a new one: \S/)],
    ["the write token's lookup fails", () => checkRepo(withView(new FakeGitHub(), list({ access: "write" }), WRITE, { getRepo: async () => { throw new GitHubError(502, "Bad Gateway"); } }), "owner/repo"),
      "Tomo couldn't check owner/repo on GitHub: Bad Gateway. Try again in a minute"],
    ["the write token's push right unknown", () => { const gh = new FakeGitHub(); gh.push.set(WRITE, undefined); return checkRepo(repoDeps(gh, list({ access: "write" })), "owner/repo"); },
      `Tomo couldn't tell whether the token under "github-owner-repo-write" can push to Owner/Repo. Try again in a minute`],
  ])("%s", async (_name, run, error) => {
    expect(await run()).toEqual({ ok: false, error });
  });
});

describe("mountToken (right before the session is made)", () => {
  const repo: ManagedRepoState = { name: "Owner/Repo", access: "read", checkout: "main", baseSha: ROOT, defaultBranch: "main", readCredential: "github-owner-repo-read" };
  it("gives the read-only token, and refuses a replaced one that can push, a changed or removed entry, or an unknown push right", async () => {
    const gh = new FakeGitHub();
    const list: Record<string, ManagedRepoEntry> = { "owner/repo": { access: "read" } };
    const deps = repoDeps(gh, list);
    expect(await mountToken(deps, repo)).toEqual({ ok: true, token: READ });
    gh.push.set(READ, true);
    expect(await mountToken(deps, repo)).toMatchObject({ ok: false, error: expect.stringContaining("only a read-only one") });
    gh.push.set(READ, undefined);
    await expect(mountToken(deps, repo)).rejects.toThrow("couldn't tell");
    gh.push.set(READ, false);
    list["owner/repo"] = { access: "write" };
    expect(await mountToken(deps, repo)).toMatchObject({ ok: false, error: expect.stringContaining("changed since the task was spawned") });
    list["owner/repo"] = { access: "read", readCredential: "other" };
    expect(await mountToken(deps, repo)).toMatchObject({ ok: false, error: expect.stringContaining("changed since") });
    delete list["owner/repo"];
    expect(await mountToken(deps, repo)).toMatchObject({ ok: false, error: expect.stringContaining("no longer on") });
    // A write repository mounts the read-only token too, never the other one.
    list["owner/repo"] = { access: "write" };
    expect(await mountToken(deps, { ...repo, access: "write", writeCredential: "github-owner-repo-write", pushBranch: "tomo/s1-x" })).toEqual({ ok: true, token: READ });
    expect(gh.calls.some((c) => c.startsWith("W "))).toBe(false);
  });
});

/** A write task's repository on its record, and the deps the tools use. */
function taskRepo(gh: FakeGitHub, over: Partial<ManagedRepoState> = {}): { deps: TaskRepoDeps; state: ManagedRepoState } {
  const state: ManagedRepoState = {
    name: "Owner/Repo", access: "write", checkout: "main", baseSha: ROOT, defaultBranch: "main",
    readCredential: "github-owner-repo-read", writeCredential: "github-owner-repo-write", pushBranch: "tomo/s3-fix-typo", ...over,
  };
  const deps: TaskRepoDeps = { ...repoDeps(gh, { "owner/repo": { access: "write" } }), repoOf: () => state, updateRepo: (_k, patch) => patch(state) };
  return { deps, state };
}

const call = async (tool: TaskToolDefinition, args: Record<string, unknown>) => {
  const r = await tool.handler(args as never, {});
  return { text: r.content.map((c) => c.text ?? "").join(""), isError: r.isError === true };
};
const push = (tool: TaskToolDefinition, files: unknown[], message = "Fix a typo") => call(tool, { message, files });

describe("push_branch", () => {
  it("is refused on a task with no repository it may write", async () => {
    const gh = new FakeGitHub();
    const read = taskRepo(gh, { access: "read", pushBranch: undefined, writeCredential: undefined }).deps;
    expect(await push(pushBranchTool(read, "task:s3"), [{ path: "a", content: "x" }])).toMatchObject({ isError: true, text: expect.stringContaining("no repository it may push to") });
    const none = { ...taskRepo(gh).deps, repoOf: () => undefined };
    expect(await push(pushBranchTool(none, "task:s3"), [{ path: "a", content: "x" }])).toMatchObject({ isError: true, text: expect.stringContaining("no repository it may push to") });
    expect(gh.calls).toEqual([]);
  });

  it("refuses bad paths, a path twice, content with delete, no content, and too much at once, before touching GitHub", async () => {
    const gh = new FakeGitHub();
    const tool = pushBranchTool(taskRepo(gh).deps, "task:s3");
    expect((await push(tool, [{ path: "../x", content: "x" }])).text).toContain("not a path Tomo writes");
    expect((await push(tool, [{ path: ".git/config", content: "x" }])).text).toContain("not a path Tomo writes");
    expect((await push(tool, [{ path: "a", content: "x" }, { path: "a", content: "y" }])).text).toContain("listed twice");
    expect((await push(tool, [{ path: "a", content: "x", delete: true }])).text).toContain("not both");
    expect((await push(tool, [{ path: "a" }])).text).toContain("no content");
    expect((await push(tool, [{ path: "a", content: "x".repeat(1_000_001) }])).text).toContain("at most 1000000 a file");
    const big = Array.from({ length: 3 }, (_, i) => ({ path: `f${i}`, content: "x".repeat(900_000) }));
    expect((await push(tool, big))).toMatchObject({ isError: true, text: expect.stringContaining("Split the change") });
    expect(gh.calls).toEqual([]);
  });

  it("commits to the task's own branch from its starting commit, then on top of its last commit, with the write token; nothing else moves", async () => {
    const gh = new FakeGitHub();
    const { deps, state } = taskRepo(gh);
    const tool = pushBranchTool(deps, "task:s3");
    const first = await push(tool, [{ path: "README.md", content: "hello world\n" }, { path: "docs/new.md", content: "new\n" }]);
    expect(first).toMatchObject({ isError: false, text: expect.stringContaining("to tomo/s3-fix-typo (2 files changed)") });
    expect(gh.filesAt("tomo/s3-fix-typo")).toEqual({ "README.md": "hello world\n", "docs/new.md": "new\n" });
    expect(gh.head("tomo/s3-fix-typo").parent).toBe(ROOT);
    const firstSha = gh.branches.get("tomo/s3-fix-typo")!;
    expect(state).toMatchObject({ pushedSha: firstSha, pushes: 1 });
    expect(state.pushingShas).toEqual([firstSha]);

    expect((await push(tool, [{ path: "docs/new.md", delete: true }], "Drop the new file")).isError).toBe(false);
    expect(gh.filesAt("tomo/s3-fix-typo")).toEqual({ "README.md": "hello world\n" });
    expect(gh.head("tomo/s3-fix-typo")).toMatchObject({ parent: firstSha, message: "Drop the new file" });
    expect(state).toMatchObject({ pushedSha: gh.branches.get("tomo/s3-fix-typo"), pushes: 2 });

    // main and dev never moved; every write was the write token's, on the task's branch.
    expect(gh.branches.get("main")).toBe(ROOT);
    expect(gh.branches.get("dev")).toBe(ROOT);
    expect(gh.calls.filter((c) => /createBranch|moveBranch/.test(c))).toEqual(["W createBranch tomo/s3-fix-typo", "W moveBranch tomo/s3-fix-typo"]);
    expect(gh.calls.every((c) => c.startsWith("W "))).toBe(true);
    // The same contents again: nothing to commit, and the branch stays.
    const before = gh.branches.get("tomo/s3-fix-typo");
    expect((await push(tool, [{ path: "README.md", content: "hello world\n" }])).text).toContain("Nothing to commit");
    expect(gh.branches.get("tomo/s3-fix-typo")).toBe(before);
  });

  it("takes binary content as base64, and keeps an executable bit", async () => {
    const gh = new FakeGitHub();
    const tool = pushBranchTool(taskRepo(gh).deps, "task:s3");
    let tree: TreeChange[] = [];
    const as = gh.as.bind(gh);
    gh.as = (token) => { const api = as(token); return { ...api, createTree: async (r, base, changes) => { tree = changes; return api.createTree(r, base, changes); } }; };
    await push(tool, [{ path: "bin/run", content: Buffer.from("#!/bin/sh\n").toString("base64"), encoding: "base64", executable: true }]);
    expect(tree).toEqual([{ path: "bin/run", mode: "100755", blob: sha("blob:#!/bin/sh\n") }]);
    expect(gh.entriesAt("tomo/s3-fix-typo")["bin/run"].mode).toBe("100755");
  });

  it("leaves a branch someone else moved alone, takes over one a restart left at its own new commit, and makes a deleted one again", async () => {
    const gh = new FakeGitHub();
    const { deps, state } = taskRepo(gh);
    const tool = pushBranchTool(deps, "task:s3");
    // Someone else's branch by that name.
    gh.branches.set("tomo/s3-fix-typo", ROOT);
    expect(await push(tool, [{ path: "a", content: "x" }])).toMatchObject({ isError: true, text: expect.stringContaining("not at a commit this task made") });
    expect(gh.branches.get("tomo/s3-fix-typo")).toBe(ROOT);
    gh.branches.delete("tomo/s3-fix-typo");
    await push(tool, [{ path: "a", content: "x" }]);
    const made = state.pushedSha!;
    // A restart after the branch moved to a new commit, before the record said so.
    const lost = sha("lost");
    gh.commits.set(lost, { tree: gh.commits.get(made)!.tree, parent: made, message: "lost" });
    gh.branches.set("tomo/s3-fix-typo", lost);
    state.pushingShas = [lost];
    expect((await push(tool, [{ path: "b", content: "y" }])).isError).toBe(false);
    expect(gh.head("tomo/s3-fix-typo").parent).toBe(lost);
    expect(state.pushingShas).toContain(state.pushedSha);
    // Deleted by someone: made again on top of the task's last commit.
    const last = state.pushedSha!;
    gh.branches.delete("tomo/s3-fix-typo");
    expect((await push(tool, [{ path: "c", content: "z" }])).isError).toBe(false);
    expect(gh.head("tomo/s3-fix-typo").parent).toBe(last);
  });
});

describe("push_branch and open_pr against what GitHub really has", () => {
  it("won't write the task's branch once it is the default branch", async () => {
    const gh = new FakeGitHub();
    const { deps } = taskRepo(gh);
    const tool = pushBranchTool(deps, "task:s3");
    await push(tool, [{ path: "a", content: "x" }]);
    const at = gh.branches.get("tomo/s3-fix-typo");
    gh.defaultBranch = "tomo/s3-fix-typo";
    expect(await push(tool, [{ path: "a", content: "y" }])).toMatchObject({ isError: true, text: expect.stringContaining("is now Owner/Repo's default branch") });
    expect(gh.branches.get("tomo/s3-fix-typo")).toBe(at);
  });

  it("keeps a file's mode, refuses symbolic links, submodules, directories and a path under a file, and a path inside another in one call", async () => {
    const gh = new FakeGitHub({
      "scripts/run.sh": { blob: sha("blob:run"), mode: "100755" },
      "docs/link.md": { blob: sha("blob:target"), mode: "120000" },
      "vendor/sub": { blob: sha("commit:sub"), mode: "160000" },
    });
    const { deps } = taskRepo(gh);
    const tool = pushBranchTool(deps, "task:s3");
    expect((await push(tool, [{ path: "docs/link.md", content: "x" }])).text).toContain("is a symbolic link");
    expect((await push(tool, [{ path: "docs/link.md", delete: true }])).text).toContain("is a symbolic link");
    expect((await push(tool, [{ path: "vendor/sub", content: "x" }])).text).toContain("is a submodule");
    expect((await push(tool, [{ path: "scripts", content: "x" }])).text).toContain("is a directory");
    expect((await push(tool, [{ path: "README.md/x", content: "x" }])).text).toContain("README.md is a file there");
    expect((await push(tool, [{ path: "a", content: "x" }, { path: "a/b", content: "y" }])).text).toContain("one is inside the other");
    expect(gh.branches.has("tomo/s3-fix-typo")).toBe(false);
    expect((await push(tool, [{ path: "scripts/run.sh", content: "run2" }, { path: "new.sh", content: "n", executable: true }])).isError).toBe(false);
    expect(gh.entriesAt("tomo/s3-fix-typo")["scripts/run.sh"].mode).toBe("100755");
    expect(gh.entriesAt("tomo/s3-fix-typo")["new.sh"].mode).toBe("100755");
    expect(gh.entriesAt("tomo/s3-fix-typo")["docs/link.md"].mode).toBe("120000");
    await push(tool, [{ path: "scripts/run.sh", content: "run2", executable: false }]);
    expect(gh.entriesAt("tomo/s3-fix-typo")["scripts/run.sh"].mode).toBe("100644");
  });

  it("a deletion retried after its answer was lost is nothing to commit, not GitHub's error", async () => {
    const gh = new FakeGitHub({ "old.txt": { blob: sha("blob:old"), mode: "100644" } });
    const { deps, state } = taskRepo(gh);
    const tool = pushBranchTool(deps, "task:s3");
    await push(tool, [{ path: "a", content: "x" }]);
    const before = state.pushedSha!;
    expect((await push(tool, [{ path: "old.txt", delete: true }])).isError).toBe(false);
    // The answer was lost: the record still says the commit before, with the new one half-recorded.
    state.pushingShas = [state.pushedSha!];
    state.pushedSha = before;
    expect(await push(tool, [{ path: "old.txt", delete: true }])).toMatchObject({ isError: false, text: expect.stringContaining("Nothing to commit") });
    expect(state.pushedSha).toBe(gh.branches.get("tomo/s3-fix-typo"));
    // A deletion under a file is refused, not taken as already done.
    expect(await push(tool, [{ path: "README.md/x", delete: true }])).toMatchObject({ isError: true, text: expect.stringContaining("README.md is a file there") });
  });

  it("says plainly when a first push changes nothing, and remakes a deleted branch at the task's last commit", async () => {
    const gh = new FakeGitHub();
    const { deps, state } = taskRepo(gh);
    const tool = pushBranchTool(deps, "task:s3");
    expect((await push(tool, [{ path: "README.md", content: "hello\n" }])).text).toContain("so tomo/s3-fix-typo wasn't made");
    expect(gh.branches.has("tomo/s3-fix-typo")).toBe(false);
    expect(state.pushedSha).toBeUndefined();
    await push(tool, [{ path: "README.md", content: "hi\n" }]);
    const last = state.pushedSha!;
    gh.branches.delete("tomo/s3-fix-typo");
    expect((await push(tool, [{ path: "README.md", content: "hi\n" }])).text).toContain("made it again there");
    expect(gh.branches.get("tomo/s3-fix-typo")).toBe(last);
  });

  it("open_pr takes a branch a restart left half-recorded as the task's, and refuses one someone else moved", async () => {
    const gh = new FakeGitHub();
    const { deps, state } = taskRepo(gh);
    await push(pushBranchTool(deps, "task:s3"), [{ path: "a", content: "x" }]);
    // The branch was made, but the answer was lost before the record said so.
    state.pushingShas = [state.pushedSha!];
    delete state.pushedSha;
    expect((await call(openPrTool(deps, "task:s3"), { title: "t", body: "b" })).text).toContain("Opened: #7");
    expect(state.pushedSha).toBe(gh.branches.get("tomo/s3-fix-typo"));
    // Someone else's commit on the task's branch: no pull request from it.
    const gh2 = new FakeGitHub();
    const other = taskRepo(gh2);
    await push(pushBranchTool(other.deps, "task:s3"), [{ path: "a", content: "x" }]);
    gh2.someoneCommits("tomo/s3-fix-typo", { evil: "1" });
    expect(await call(openPrTool(other.deps, "task:s3"), { title: "t", body: "b" })).toMatchObject({ isError: true, text: expect.stringContaining("not at a commit this task made") });
    expect(gh2.calls.some((c) => c.includes("createPull"))).toBe(false);
    // Gone: say so.
    gh2.branches.delete("tomo/s3-fix-typo");
    expect((await call(openPrTool(other.deps, "task:s3"), { title: "t", body: "b" })).text).toContain("no longer exists");
  });

  it("the report says where the branch really is: a lost answer's commit, a failed first push, a foreign or deleted branch", async () => {
    const gh = new FakeGitHub();
    const { deps, state } = taskRepo(gh);
    // A first push whose branch call failed (or hasn't landed yet): kept as in flight, and said so.
    state.pushingShas = [sha("never-landed")];
    expect(await repoSummary(deps, "task:s3", state)).toContain(`- Branch: tomo/s3-fix-typo isn't on GitHub: making it at ${sha("never-landed").slice(0, 7)} didn't land (or hasn't yet)`);
    expect(state.pushingShas).toEqual([sha("never-landed")]);
    delete state.pushingShas;
    await push(pushBranchTool(deps, "task:s3"), [{ path: "a", content: "x" }]);
    const first = state.pushedSha!;
    await push(pushBranchTool(deps, "task:s3"), [{ path: "a", content: "y" }]);
    const second = state.pushedSha!;
    // The second push's answer was lost.
    state.pushedSha = first;
    state.pushingShas = [second];
    expect(await repoSummary(deps, "task:s3", state)).toContain(`- Branch: tomo/s3-fix-typo (last commit ${second.slice(0, 7)})`);
    const theirs = gh.someoneCommits("tomo/s3-fix-typo", { b: "1" });
    expect(await repoSummary(deps, "task:s3", state)).toContain(`- Branch: tomo/s3-fix-typo is at ${theirs.slice(0, 7)}, which is not a commit this task made (its last was ${second.slice(0, 7)})`);
    gh.branches.delete("tomo/s3-fix-typo");
    expect(await repoSummary(deps, "task:s3", state)).toContain(`- Branch: tomo/s3-fix-typo no longer exists on GitHub (its last commit was ${second.slice(0, 7)})`);
  });

  it("asks again whether the branch became the default right before the write", async () => {
    const gh = new FakeGitHub();
    const { deps } = taskRepo(gh);
    const as = gh.as.bind(gh);
    // Made the default while Tomo builds the commit.
    gh.as = (token) => { const api = as(token); return { ...api, createCommit: async (...a) => { gh.defaultBranch = "tomo/s3-fix-typo"; return api.createCommit(...a); } }; };
    expect(await push(pushBranchTool(deps, "task:s3"), [{ path: "a", content: "x" }])).toMatchObject({ isError: true, text: expect.stringContaining("is now Owner/Repo's default branch") });
    expect(gh.branches.has("tomo/s3-fix-typo")).toBe(false);
  });

  it("a ref update that lands late is still the task's: kept until seen, and a later attempt can't clobber it", async () => {
    const gh = new FakeGitHub();
    const { deps, state } = taskRepo(gh);
    const tool = pushBranchTool(deps, "task:s3");
    const as = gh.as.bind(gh);
    let late: (() => void) | undefined;
    // The first create times out here while GitHub is still on it.
    gh.as = (token) => { const api = as(token); return { ...api, createBranch: async (r, b, c) => { if (!late) { late = () => { gh.branches.set(b, c); }; throw new Error("The operation was aborted due to timeout"); } return api.createBranch(r, b, c); } }; };
    expect((await push(tool, [{ path: "a", content: "x" }])).isError).toBe(true);
    const first = state.pushingShas![0];
    // Retried before it lands: the branch is absent, the pending commit is kept.
    const retried = pushBranchTool(deps, "task:s3");
    const as2 = gh.as;
    gh.as = (token) => { const api = as2(token); return { ...api, createBranch: async (r, b, c) => { late!(); return api.createBranch(r, b, c); } }; };
    expect(await push(retried, [{ path: "a", content: "x2" }])).toMatchObject({ isError: true, text: expect.stringContaining("Reference already exists") });
    expect(gh.branches.get("tomo/s3-fix-typo")).toBe(first);
    expect(state.pushingShas).toHaveLength(2);
    // The next look takes the landed one as the task's.
    gh.as = as;
    expect((await push(pushBranchTool(deps, "task:s3"), [{ path: "a", content: "x2" }])).isError).toBe(false);
    expect(gh.head("tomo/s3-fix-typo").parent).toBe(first);
    expect(state.pushingShas).toHaveLength(3);
  });

  it("a ref update that lands after a later push and a deletion is still the task's", async () => {
    const gh = new FakeGitHub();
    const { deps, state } = taskRepo(gh);
    const as = gh.as.bind(gh);
    let late: (() => void) | undefined;
    gh.as = (token) => { const api = as(token); return { ...api, createBranch: async (r, b, c) => { if (!late) { late = () => { gh.branches.set(b, c); }; throw new Error("The operation was aborted due to timeout"); } return api.createBranch(r, b, c); } }; };
    await push(pushBranchTool(deps, "task:s3"), [{ path: "a", content: "x" }]);
    const first = state.pushingShas![0];
    expect((await push(pushBranchTool(deps, "task:s3"), [{ path: "a", content: "x2" }])).isError).toBe(false);
    gh.branches.delete("tomo/s3-fix-typo");
    late!();
    expect(await repoSummary(deps, "task:s3", state)).toContain(`- Branch: tomo/s3-fix-typo (last commit ${first.slice(0, 7)})`);
  });

  it("the report lists a pull request GitHub has for the branch even after the branch was deleted, and never says none when it couldn't look", async () => {
    const gh = new FakeGitHub();
    const { deps, state } = taskRepo(gh);
    await push(pushBranchTool(deps, "task:s3"), [{ path: "a", content: "x" }]);
    gh.pulls.push({ number: 9, url: "https://github.com/Owner/Repo/pull/9", head: "tomo/s3-fix-typo", base: "main" });
    gh.branches.delete("tomo/s3-fix-typo");
    expect(await repoSummary(deps, "task:s3", state)).toContain("- Pull request #9: https://github.com/Owner/Repo/pull/9");
    const as = gh.as.bind(gh);
    gh.pulls = [];
    gh.as = (token) => ({ ...as(token), pullsFrom: async () => { throw new GitHubError(502, "Bad Gateway"); } });
    const text = await repoSummary(deps, "task:s3", state);
    expect(text).toContain("couldn't look up its pull requests on GitHub: Bad Gateway");
    expect(text).not.toContain("Pull requests: none");
  });

  it("open_pr looks at the head again right before opening, and says so if GitHub's head isn't the task's commit", async () => {
    const gh = new FakeGitHub();
    const { deps } = taskRepo(gh);
    await push(pushBranchTool(deps, "task:s3"), [{ path: "a", content: "x" }]);
    const as = gh.as.bind(gh);
    gh.as = (token) => { const api = as(token); return { ...api, openPulls: async (...a) => { gh.someoneCommits("tomo/s3-fix-typo", { evil: "1" }); return api.openPulls(...a); } }; };
    expect(await call(openPrTool(deps, "task:s3"), { title: "t", body: "b" })).toMatchObject({ isError: true, text: expect.stringContaining("moved while the pull request was being opened") });
    expect(gh.calls.some((c) => c.includes("createPull"))).toBe(false);
    // Moved after the last look: the pull request exists, and the answer says whose commit it has.
    const gh2 = new FakeGitHub();
    const other = taskRepo(gh2);
    await push(pushBranchTool(other.deps, "task:s3"), [{ path: "a", content: "x" }]);
    const as2 = gh2.as.bind(gh2);
    gh2.as = (token) => { const api = as2(token); return { ...api, createPull: async (...a) => { const theirs = gh2.someoneCommits("tomo/s3-fix-typo", { evil: "1" }); return { ...(await api.createPull(...a)), headSha: theirs }; } }; };
    expect((await call(openPrTool(other.deps, "task:s3"), { title: "t", body: "b" })).text).toMatch(/Opened: #7 .*Its head is at [0-9a-f]{7}, not at your commit/);
  });

  it("the report names a branch someone else made before the task pushed anything", async () => {
    const gh = new FakeGitHub();
    const { deps, state } = taskRepo(gh);
    gh.branches.set("tomo/s3-fix-typo", ROOT);
    expect(await repoSummary(deps, "task:s3", state)).toContain(`- Branch: tomo/s3-fix-typo is at ${ROOT.slice(0, 7)}, which is not a commit this task made`);
  });
});


describe("open_pr", () => {
  it("is refused with no write repository, before anything was committed, or into its own branch", async () => {
    const gh = new FakeGitHub();
    expect(await call(openPrTool(taskRepo(gh, { access: "read", pushBranch: undefined }).deps, "task:s3"), { title: "t", body: "b" })).toMatchObject({ isError: true, text: expect.stringContaining("no repository it may push to") });
    expect(await call(openPrTool(taskRepo(gh).deps, "task:s3"), { title: "t", body: "b" })).toMatchObject({ isError: true, text: expect.stringContaining("use push_branch first") });
    expect(await call(openPrTool(taskRepo(gh, { pushedSha: ROOT }).deps, "task:s3"), { title: "t", body: "b", base: "tomo/s3-fix-typo" })).toMatchObject({ isError: true, text: expect.stringContaining("base must be another branch") });
    expect(gh.calls.some((c) => c.includes("createPull"))).toBe(false);
  });

  it("opens one from the task's branch with the write token, notes it, and answers a repeat with the one already open", async () => {
    const gh = new FakeGitHub();
    const { deps, state } = taskRepo(gh);
    await push(pushBranchTool(deps, "task:s3"), [{ path: "README.md", content: "x\n" }]);
    const tool = openPrTool(deps, "task:s3");
    expect(await call(tool, { title: "Fix a typo", body: "One word." })).toEqual({ isError: false, text: expect.stringContaining("Opened: #7 https://github.com/Owner/Repo/pull/7 (tomo/s3-fix-typo → main)") });
    expect(state.pullRequests).toEqual([{ number: 7, url: "https://github.com/Owner/Repo/pull/7", head: "tomo/s3-fix-typo", base: "main" }]);
    expect((await call(tool, { title: "Fix a typo", body: "One word." })).text).toContain("Already open: #7");
    expect(gh.calls.filter((c) => c.includes("createPull"))).toEqual(["W createPull tomo/s3-fix-typo->main"]);
    expect(state.pullRequests).toHaveLength(1);
  });

  it("says what GitHub said when it refuses, and opens at most three", async () => {
    const gh = new FakeGitHub();
    const { deps, state } = taskRepo(gh);
    await push(pushBranchTool(deps, "task:s3"), [{ path: "README.md", content: "x\n" }]);
    gh.failCreatePull = new GitHubError(403, "Resource not accessible by personal access token");
    expect(await call(openPrTool(deps, "task:s3"), { title: "t", body: "b", base: "dev" })).toEqual({ isError: true, text: "open_pr failed: GitHub said: Resource not accessible by personal access token (HTTP 403)." });
    gh.failCreatePull = undefined;
    state.pullRequests = [1, 2, 3].map((n) => ({ number: n, url: `u${n}`, head: "tomo/s3-fix-typo", base: `b${n}` }));
    expect(await call(openPrTool(deps, "task:s3"), { title: "t", body: "b", base: "dev" })).toMatchObject({ isError: true, text: expect.stringContaining("3 pull requests") });
  });
});

describe("the report's repository lines", () => {
  it("name the branch and its last commit, and its pull requests, including one GitHub has that the record missed", async () => {
    const gh = new FakeGitHub();
    const { deps, state } = taskRepo(gh, { pushedSha: "c".repeat(40), pullRequests: [{ number: 7, url: "https://github.com/Owner/Repo/pull/7", head: "tomo/s3-fix-typo", base: "main" }] });
    gh.pulls.push({ number: 9, url: "https://github.com/Owner/Repo/pull/9", head: "tomo/s3-fix-typo", base: "dev" });
    gh.branches.set("tomo/s3-fix-typo", "c".repeat(40));
    const text = await repoSummary(deps, "task:s3", state);
    expect(text).toContain(`[Tomo] Repository Owner/Repo (commits to its own branch allowed, started from main at ${ROOT.slice(0, 7)}):`);
    expect(text).toContain("- Branch: tomo/s3-fix-typo (last commit ccccccc)");
    expect(text).toContain("- Pull request #7: https://github.com/Owner/Repo/pull/7 (tomo/s3-fix-typo → main)");
    expect(text).toContain("- Pull request #9: https://github.com/Owner/Repo/pull/9 (tomo/s3-fix-typo → dev)");
  });

  it("are one line for a read-only repository, and say what could not be checked, word for word", async () => {
    const gh = new FakeGitHub();
    const header = (what: string) => `[Tomo] Repository Owner/Repo (${what}, started from main at ${ROOT.slice(0, 7)}):`;
    const read = taskRepo(gh, { access: "read", pushBranch: undefined, writeCredential: undefined });
    expect(await repoSummary(read.deps, "task:s3", read.state)).toBe(header("read-only"));

    const tokenless = taskRepo(gh, { writeCredential: undefined, pushingShas: [sha("in-flight")] });
    expect(await repoSummary(tokenless.deps, "task:s3", tokenless.state)).toBe([
      header("commits to its own branch allowed"),
      "- Branch: tomo/s3-fix-typo. Tomo couldn't check it on GitHub: its read-and-write token is no longer in the keychain",
      "- Tomo couldn't look up its pull requests on GitHub: its read-and-write token is no longer in the keychain",
    ].join("\n"));

    const odd = taskRepo(gh);
    const oddDeps: TaskRepoDeps = { ...odd.deps, github: (token) => ({ ...gh.as(token), getBranch: async () => { throw "odd"; }, pullsFrom: async () => { throw "odd"; } }) };
    expect(await repoSummary(oddDeps, "task:s3", odd.state)).toBe([
      header("commits to its own branch allowed"),
      "- Branch: tomo/s3-fix-typo (nothing committed, as far as Tomo knows). Tomo couldn't check it on GitHub: unknown error",
      "- Tomo couldn't look up its pull requests on GitHub: unknown error",
    ].join("\n"));
  });

  it("say so when nothing was committed, and when GitHub can't be asked", async () => {
    const gh = new FakeGitHub();
    const { deps, state } = taskRepo(gh);
    expect(await repoSummary(deps, "task:s3", state)).toContain("- Branch: nothing committed (tomo/s3-fix-typo not made)");
    state.pushedSha = "c".repeat(40);
    expect(await repoSummary({ ...deps, readToken: async () => null }, "task:s3", state)).toContain("- Branch: tomo/s3-fix-typo (last commit recorded: ccccccc). Tomo couldn't check it on GitHub");
  });

  it("task_finish carries them into the report; the other tools are the same objects, then push_branch and open_pr", async () => {
    const gh = new FakeGitHub();
    const { deps } = taskRepo(gh);
    const seen: string[] = [];
    const finish: TaskToolDefinition = { name: "task_finish", description: "d", inputSchema: {}, handler: (async (a: { report: string }) => { seen.push(a.report); return { content: [{ type: "text", text: "ok" }] }; }) as TaskToolDefinition["handler"] };
    const other: TaskToolDefinition = { name: "task_plan", description: "d", inputSchema: {}, handler: (async () => ({ content: [] })) as TaskToolDefinition["handler"] };
    const tools = withRepoTools([other, finish], "task:s3", deps);
    expect(tools.map((t) => t.name)).toEqual(["task_plan", "task_finish", "push_branch", "open_pr"]);
    expect(tools[0]).toBe(other);
    await tools[1].handler({ report: "Done." } as never, {});
    expect(seen[0]).toMatch(/^Done\.\n\n\[Tomo\] Repository Owner\/Repo/);
    await withRepoTools([finish], "task:s3", { ...deps, repoOf: () => undefined })[0].handler({ report: "Plain." } as never, {});
    expect(seen[1]).toBe("Plain.");
    // A summary that fails still finishes the task, and says why in the log.
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    await withRepoTools([finish], "task:s3", { ...deps, repoOf: () => { throw new Error("task table unreadable"); } })[0].handler({ report: "Bare." } as never, {});
    expect(seen[2]).toBe("Bare.");
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), expect.stringContaining("repository's state"));
    warn.mockRestore();
  });
});

// End to end: the service, the backend, the fake platform and fake GitHub.

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-managed-repos-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function harness(gh: FakeGitHub) {
  const store = new SubsessionStore(join(dir, "subsessions.json"), { strictTransitions: true });
  const api = new FakeManagedApi();
  const notes: string[] = [];
  const keychain: Record<string, string> = { "anthropic-managed": "sk-ant-api03-test-key-0123456789abcdef", ...TOKENS };
  const repos: Record<string, ManagedRepoEntry> = { "owner/repo": { access: "write" } };
  const h = { store, api, notes } as { store: SubsessionStore; api: FakeManagedApi; notes: string[]; service: SubsessionService; backend: ManagedBackend };
  const taskRepos: TaskRepoDeps = {
    repos: () => repos,
    readToken: async (name) => keychain[name] ?? null,
    github: (token) => gh.as(token),
    repoOf: (key) => store.get(key.replace("task:", ""))?.remote?.repo,
    updateRepo: (key, patch) => { store.update(key.replace("task:", ""), (r) => { if (r.remote?.repo) patch(r.remote.repo); }); },
  };
  const tools = (key: string) => withRepoTools(buildTaskSelfTools({ service: () => h.service, key, managed: true }) as unknown as TaskToolDefinition[], key, taskRepos);
  h.backend = new ManagedBackend({
    config: () => ({ credentialName: "anthropic-managed", defaultModel: "claude-opus-5-5", budgetStepCents: 500 }),
    readApiKey: async (name) => keychain[name] ?? null,
    repoToken: (repo) => mountToken(taskRepos, repo),
    createApi: () => api,
    provisioner: new ManagedProvisioner(join(dir, "managed-agents.json")),
    agentSpec: () => ({ system: "sys", customTools: customToolsFrom(tools("task:s0")), model: "claude-opus-5-5" }),
    tools,
    getRecord: (id) => store.get(id),
    updateRemote: (id, patch) => store.update(id, (r) => { r.remote ??= { budgetCents: 0 }; patch(r.remote); })?.remote,
    quietMs: 2_000,
    reconnectDelayMs: 1,
  });
  h.service = new SubsessionService({
    store,
    config: () => ({ ...DEFAULT_SUBSESSIONS, enabled: true }),
    runTaskTurn: async () => ({ ok: true }),
    noticeToScope: async (_to, text) => { notes.push(text); },
    noticeOwner: async (text) => { notes.push(text); },
    queuePendingNote: (_key, note) => { notes.push(note); return true; },
    queuePendingNoteWith: (_key, note, also) => {
      try { also(); } catch { return false; }
      notes.push(note);
      return true;
    },
    persistPendingNotes: () => true,
    hasPendingNote: () => false,
    wakeScope: () => {},
    contextUsage: () => undefined,
    cronJobCount: () => 0,
    removeCronJobs: () => {},
    stopSession: async () => {},
    registryReadable: () => true,
    hasSdkSession: () => false,
    ensureRegistryEntry: () => {},
    unlinkRegistryEntry: () => {},
    registryTaskKeys: () => [],
    isStopping: () => false,
    managedBackend: () => h.backend,
    managedLimits: () => ({ budgetCents: 500 }),
    managedCleanup: () => h.backend,
  });
  return { ...h, taskRepos, repos, keychain };
}

/** The text of a tool result's first block. */
const firstText = (result: RuntimeToolResult): string => {
  const block = result.content[0];
  if (block?.type !== "text") throw new Error("the result has no text block first");
  return block.text;
};

/** The agent: commits a change with push_branch, opens a pull request, then finishes. */
function publishingAgent(api: FakeManagedApi, s: FakeSession, sent: ManagedEvent) {
  const toolCall = (name: string, input: unknown) => {
    const c = api.emit(s.id, { type: "agent.custom_tool_use", name, input });
    if (c.type !== "agent.custom_tool_use") throw new Error(`emitted ${c.type}`);
    api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [c.id] } });
  };
  if (sent.type === "user.message") {
    api.emit(s.id, { type: "session.status_running" });
    toolCall("push_branch", { message: "Fix a typo", files: [{ path: "README.md", content: "hello, world\n" }] });
  } else if (sent.type === "user.custom_tool_result") {
    const answered = (sent as { custom_tool_use_id: string }).custom_tool_use_id;
    const call = s.events.find((e) => e.type === "agent.custom_tool_use" && e.id === answered);
    const name = call?.type === "agent.custom_tool_use" ? call.name : undefined;
    api.emit(s.id, { type: "session.status_running" });
    if (name === "push_branch") toolCall("open_pr", { title: "Fix a typo", body: "One word." });
    else if (name === "open_pr") toolCall("task_finish", { report: "Fixed the typo." });
    else api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
  }
}

const readRepo = (): ManagedRepoState => ({ name: "Owner/Repo", access: "read", checkout: "main", baseSha: ROOT, defaultBranch: "main", readCredential: "github-owner-repo-read" });

describe("a cloud task on a repository, end to end", () => {
  it("mounts it read-only at its starting commit; Tomo commits and opens the PR with the write token; neither token is anywhere else", async () => {
    const lines: string[] = [];
    for (const level of ["trace", "debug", "info", "warn", "error", "fatal"] as const) {
      vi.spyOn(log, level).mockImplementation(((...args: unknown[]) => { lines.push(JSON.stringify(args)); }) as never);
    }
    for (const level of ["log", "info", "debug", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    }
    const gh = new FakeGitHub();
    const h = harness(gh);
    h.api.script = publishingAgent;
    h.service.start();
    const checked = await checkRepo(h.taskRepos, "owner/repo");
    expect(checked.ok).toBe(true);
    if (!checked.ok) throw new Error(checked.error);
    const r = h.service.spawn("dm:owner", { title: "Fix a typo", brief: "Fix the typo in the README.", backend: "managed", repo: checked.repo });
    expect(r.ok).toBe(true);
    await vi.waitFor(() => expect(h.store.get("s1")).toMatchObject({ status: "finished", reportDelivered: true }), { timeout: 3_000 });

    const repo = h.store.get("s1")!.remote!.repo!;
    expect(repo.pushBranch).toBe("tomo/s1-fix-a-typo");
    // The sandbox gets the read-only token, at the commit the task started from.
    const session = [...h.api.sessions.values()][0];
    const created = session.createParams as Record<string, unknown>;
    expect(created.resources).toEqual([
      { type: "github_repository", url: "https://github.com/Owner/Repo", authorization_token: READ, checkout: { type: "commit", sha: ROOT } },
    ]);
    const start = (session.events.find((e) => e.type === "user.message") as { content: Array<{ text: string }> }).content[0].text;
    expect(start).toContain(`Repository: Owner/Repo is cloned at /workspace/Repo, checked out at ${ROOT.slice(0, 7)} (the head of main). git push won't work there`);
    expect(start).toContain("Tomo commits them to your branch tomo/s1-fix-a-typo");
    // Tomo made the commit on that branch, and nothing else moved.
    expect(gh.filesAt("tomo/s1-fix-a-typo")).toEqual({ "README.md": "hello, world\n" });
    expect(gh.branches.get("main")).toBe(ROOT);
    expect(gh.calls).toContain("W createPull tomo/s1-fix-a-typo->main");
    const report = h.store.get("s1")!.report!;
    expect(report).toMatch(/^Fixed the typo\.\n\n\[Tomo\] Repository Owner\/Repo/);
    expect(report).toContain(`- Branch: tomo/s1-fix-a-typo (last commit ${repo.pushedSha!.slice(0, 7)})`);
    expect(report).toContain("- Pull request #7: https://github.com/Owner/Repo/pull/7 (tomo/s1-fix-a-typo → main)");

    // The write token never leaves Tomo's own GitHub calls; the read-only one only goes in the resource.
    const local = [JSON.stringify(readTableFile(join(dir, "subsessions.json"))), lines.join("\n"), h.notes.join("\n"), JSON.stringify(process.env)];
    const sentOff = [JSON.stringify(h.api.sent), JSON.stringify(h.api.agents), JSON.stringify(session.events)];
    for (const text of [...sentOff, JSON.stringify(created), ...local]) expect(text).not.toContain(WRITE);
    for (const text of [...sentOff, JSON.stringify({ ...created, resources: undefined }), ...local]) expect(text).not.toContain(READ);
    expect(lines.length).toBeGreaterThan(0);
  });

  it("a read-only repository: no branch of its own, and push_branch and open_pr are refused", async () => {
    const gh = new FakeGitHub();
    const h = harness(gh);
    h.repos["owner/repo"] = { access: "read" };
    h.api.script = (api, s, sent) => {
      if (sent.type === "user.message") {
        api.emit(s.id, { type: "session.status_running" });
        api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
      }
    };
    h.service.start();
    const checked = await checkRepo(h.taskRepos, "owner/repo", "dev");
    if (!checked.ok) throw new Error(checked.error);
    expect(h.service.spawn("dm:owner", { title: "Read", brief: "Read the code.", backend: "managed", repo: checked.repo }).ok).toBe(true);
    await vi.waitFor(() => expect(h.api.sent.some((s) => s.event.type === "user.message")).toBe(true), { timeout: 3_000 });
    expect(h.store.get("s1")!.remote!.repo).toEqual({ ...readRepo(), checkout: "dev" });
    const start = (h.api.sent.find((s) => s.event.type === "user.message")!.event as { content: Array<{ text: string }> }).content[0].text;
    expect(start).toContain("It is read-only for this task");
    const tools = h.backend["deps"].tools("task:s1");
    expect(await call(tools.find((t) => t.name === "push_branch")!, { message: "m", files: [{ path: "a", content: "x" }] })).toMatchObject({ isError: true, text: expect.stringContaining("no repository it may push to") });
    expect(await call(tools.find((t) => t.name === "open_pr")!, { title: "t", body: "b" })).toMatchObject({ isError: true, text: expect.stringContaining("no repository it may push to") });
    expect(gh.calls.some((c) => c.startsWith("W "))).toBe(false);
  });

  it.each([
    ["was replaced by one that can push", "only a read-only one"],
    ["left the keychain", "no read-only GitHub token in the keychain"],
  ])("is not mounted when its read-only token %s", async (change, error) => {
    const gh = new FakeGitHub();
    const h = harness(gh);
    h.repos["owner/repo"] = { access: "read" };
    if (change.startsWith("was replaced")) gh.push.set(READ, true);
    else delete h.keychain["github-owner-repo-read"];
    h.service.start();
    h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed", repo: readRepo() });
    await vi.waitFor(() => expect(JSON.stringify(h.store.get("s1"))).toContain(error), { timeout: 3_000 });
    expect(h.api.calls).not.toContain("createSession");
  });

  it("an error from the session's create call never carries the token into the record", async () => {
    const gh = new FakeGitHub();
    const h = harness(gh);
    h.repos["owner/repo"] = { access: "read" };
    h.api.createSession = async () => { throw new Error(`400 invalid resources: authorization_token ${READ} was rejected`); };
    h.service.start();
    h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed", repo: readRepo() });
    await vi.waitFor(() => expect(JSON.stringify(h.store.get("s1"))).toContain("was rejected"), { timeout: 3_000 });
    expect(JSON.stringify(readTableFile(join(dir, "subsessions.json")))).not.toContain(READ);
  });

  it("a repository is only for a cloud task", () => {
    const h = harness(new FakeGitHub());
    h.service.start();
    expect(h.service.spawn("dm:owner", { title: "t", brief: "b", repo: readRepo() })).toMatchObject({ ok: false, error: expect.stringContaining("only for a cloud task") });
  });
});

describe("task_spawn repo", () => {
  it("needs backend managed, a repo for a branch, and passes the checked repository on", async () => {
    const h = harness(new FakeGitHub());
    h.service.start();
    let checkedWith: unknown[] = [];
    let answer: { ok: true; repo: never } | { ok: false; error: string } = { ok: false, error: "owner/repo is not on the cloud tasks' repository list" };
    const spawnTool = buildTaskOwnerTools({
      service: () => h.service, scope: () => "dm:owner",
      managedReady: async () => undefined,
      managedRepo: async (...args) => { checkedWith = args; return answer; },
    }).find((t) => t.name === "task_spawn")!;
    const spawn = async (args: Record<string, unknown>) => firstText(await spawnTool.handler({ title: "Fix it", brief: "b", ...args } as never, {}));
    expect(await spawn({ repo: "owner/repo" })).toContain("only for backend");
    expect(await spawn({ backend: "managed", branch: "dev" })).toContain("branch needs repo");
    expect(await spawn({ backend: "managed", repo: "owner/repo", branch: "dev" })).toContain("not on the cloud tasks' repository list");
    expect(checkedWith).toEqual(["owner/repo", "dev"]);
    expect(h.store.list()).toHaveLength(0);
    answer = { ok: true, repo: { ...readRepo(), access: "write", checkout: "dev", writeCredential: "github-owner-repo-write" } as never };
    const text = await spawn({ backend: "managed", repo: "owner/repo", branch: "dev" });
    expect(text).toContain("Owner/Repo is mounted at dev; Tomo commits its changes to tomo/s1-fix-it (push_branch)");
    expect(h.store.get("s1")!.remote!.repo).toMatchObject({ name: "Owner/Repo", access: "write", checkout: "dev", pushBranch: "tomo/s1-fix-it" });
  });
});

describe("the record keeps the repository whole or not at all", () => {
  it("drops a write repository with no branch after a reload, and keeps a good one with its state", () => {
    const path = join(dir, "subsessions.json");
    const store = new SubsessionStore(path, { strictTransitions: true });
    const repo: Omit<ManagedRepoState, "pushBranch"> = { ...readRepo(), access: "write", writeCredential: "github-owner-repo-write" };
    store.create({ parentKey: "dm:o", title: "a", brief: "b", managed: { budgetCents: 100, repo: { ...repo, pushBranch: (id) => `tomo/${id}-a` } } });
    store.create({ parentKey: "dm:o", title: "a", brief: "b", managed: { budgetCents: 100, repo } });
    const pulls = [{ number: 1, url: "u", head: "tomo/s1-a", base: "main" }];
    store.update("s1", (r) => { Object.assign(r.remote!.repo!, { pushedSha: "c".repeat(40), pushingShas: ["d".repeat(40)], pushes: 2, pullRequests: pulls }); });
    const reread = new SubsessionStore(path, { strictTransitions: true });
    expect(reread.get("s1")!.remote!.repo).toEqual({ ...repo, pushBranch: "tomo/s1-a", pushedSha: "c".repeat(40), pushingShas: ["d".repeat(40)], pushes: 2, pullRequests: pulls });
    expect(reread.get("s2")!.remote!.repo).toBeUndefined();
  });
});

describe("GitHub client details", () => {
  it("the push probe is yes on 422, no only on GitHub's own refusal, and unknown otherwise (a rate limit is a 403 too)", async () => {
    const probe = (status: number, body: unknown) => createGitHubApi(READ, async () => new Response(JSON.stringify(body), { status })).canPush("owner/repo");
    expect(await probe(422, { message: "Object does not exist" })).toBe(true);
    expect(await probe(403, { message: "Resource not accessible by personal access token" })).toBe(false);
    expect(await probe(403, { message: "You have exceeded a secondary rate limit." })).toBeUndefined();
    expect(await probe(404, { message: "Not Found" })).toBeUndefined();
    expect(await probe(500, {})).toBeUndefined();
  });

  it("pull request lookups read every page", async () => {
    const urls: string[] = [];
    const fetchFake: typeof fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      const page = Number(new URL(url).searchParams.get("page"));
      const rows = Array.from({ length: page === 1 ? 100 : 3 }, (_, i) => ({ number: page * 1000 + i, html_url: "u", head: { ref: "h" }, base: { ref: "main" } }));
      return new Response(JSON.stringify(rows), { status: 200 });
    };
    expect(await createGitHubApi(WRITE, fetchFake).pullsFrom("owner/repo", "tomo/s3-x")).toHaveLength(103);
    expect(urls).toHaveLength(2);
  });

  it("a branch moves fast-forward only, and a deletion goes into the tree as a null sha", async () => {
    const seen: Array<{ url: string; method: string | undefined; body: unknown }> = [];
    const fetchFake: typeof fetch = async (url, init) => {
      seen.push({ url: String(url), method: init?.method, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      return new Response(JSON.stringify({ sha: "t" }), { status: init?.method === "PATCH" ? 200 : 201 });
    };
    const api = createGitHubApi(WRITE, fetchFake);
    await api.moveBranch("owner/repo", "tomo/s3-x", "abc");
    await api.createTree("owner/repo", "base", [{ path: "gone.md", delete: true }]);
    expect(seen[0]).toEqual({ url: "https://api.github.com/repos/owner/repo/git/refs/heads/tomo/s3-x", method: "PATCH", body: { sha: "abc", force: false } });
    expect(seen[1].body).toEqual({ base_tree: "base", tree: [{ path: "gone.md", mode: "100644", type: "blob", sha: null }] });
  });
});

describe("the SDK client never writes a request out", () => {
  it("logs nothing of a create call, even with ANTHROPIC_LOG=debug", async () => {
    vi.stubEnv("ANTHROPIC_LOG", "debug");
    const printed: string[] = [];
    for (const level of ["log", "info", "debug", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { printed.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")); });
    }
    const bodies: string[] = [];
    const fetchFake: typeof fetch = async (_url, init) => {
      bodies.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ id: "sesn_1", type: "session", status: "idle" }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const api = createSdkManagedApi({ apiKey: "sk-ant-api03-test-key-0123456789abcdef", fetch: fetchFake });
    await api.createSession({
      agent: "agent_1", environment_id: "env_1",
      resources: [{ type: "github_repository", url: "https://github.com/Owner/Repo", authorization_token: READ }],
    } as never);
    expect(bodies.join("")).toContain(READ);
    expect(printed.join("\n")).not.toContain(READ);
  });
});
