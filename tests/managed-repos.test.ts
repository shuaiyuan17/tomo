/**
 * Cloud tasks on a GitHub repository: the owner's list, the token kept in
 * the keychain and handed only to the session's github_repository resource
 * and to Tomo's own GitHub client, open_pr's rules, and what the report
 * says about the branch and the pull request.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SUBSESSIONS } from "../src/config.js";
import { log } from "../src/logger.js";
import { SubsessionService } from "../src/agent/subsessions/service.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import { ManagedBackend } from "../src/agent/managed/backend.js";
import { ManagedProvisioner } from "../src/agent/managed/provision.js";
import { createSdkManagedApi } from "../src/agent/managed/api.js";
import { customToolsFrom, type TaskToolDefinition } from "../src/agent/managed/tools.js";
import {
  checkRepo, createGitHubApi, GitHubError, isOwnBranch, mountToken, openPrTool, pushPrefixFor, repoCredentialName, repoKey, repoSummary, validBranchName, withRepoTools,
  type GitHubApi, type GitHubPull, type ManagedRepoEntry, type RepoDeps, type TaskRepoDeps,
} from "../src/agent/managed/repos.js";
import { buildTaskOwnerTools, buildTaskSelfTools } from "../src/mcp/subsession-tools.js";
import type { ManagedRepoState } from "../src/agent/subsessions/types.js";
import { FakeManagedApi, type FakeSession } from "./helpers/fake-managed-api.js";
import { configLoader } from "./helpers/config-loader.js";
import type { ManagedEvent } from "../src/agent/managed/api.js";

const TOKEN = "github_pat_11TESTTOKEN0123456789_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

/** GitHub as one repository's token sees it. */
class FakeGitHub implements GitHubApi {
  calls: string[] = [];
  visible = true;
  archived = false;
  push: boolean | undefined = true;
  rules: Array<{ type: string; rulesetId?: number }> = [{ type: "pull_request", rulesetId: 1 }];
  bypass: Record<number, string> = { 1: "never" };
  branches = new Map<string, { sha: string; protected: boolean }>([["main", { sha: SHA_A, protected: true }], ["dev", { sha: SHA_A, protected: false }]]);
  pulls: GitHubPull[] = [];
  failCreate?: GitHubError;
  async getRepo(repo: string) {
    this.calls.push(`getRepo ${repo}`);
    if (!this.visible) throw new GitHubError(404, "Not Found");
    return { fullName: "Owner/Repo", defaultBranch: "main", archived: this.archived };
  }
  async getBranch(_repo: string, branch: string) { this.calls.push(`getBranch ${branch}`); return this.branches.get(branch); }
  async branchRules() { this.calls.push("branchRules"); return this.rules; }
  async rulesetBypass(_repo: string, id: number) { this.calls.push(`rulesetBypass ${id}`); return this.bypass[id]; }
  async canPush() { this.calls.push("canPush"); return this.push; }
  async branchesUnder(_repo: string, prefix: string) {
    this.calls.push(`branchesUnder ${prefix}`);
    return [...this.branches.keys()].filter((b) => b === prefix || b.startsWith(`${prefix}-`));
  }
  async openPulls(_repo: string, head: string) { this.calls.push(`openPulls ${head}`); return this.pulls.filter((p) => p.head === head); }
  async pullsFrom(_repo: string, head: string) { this.calls.push(`pullsFrom ${head}`); return this.pulls.filter((p) => p.head === head); }
  async createPull(_repo: string, pr: { title: string; body: string; head: string; base: string }) {
    this.calls.push(`createPull ${pr.head}->${pr.base}`);
    if (this.failCreate) throw this.failCreate;
    const made = { number: this.pulls.length + 7, url: `https://github.com/Owner/Repo/pull/${this.pulls.length + 7}`, head: pr.head, base: pr.base };
    this.pulls.push(made);
    return made;
  }
}

function repoDeps(gh: FakeGitHub, repos: Record<string, ManagedRepoEntry>, tokens: Record<string, string> = { "github-owner-repo": TOKEN }): RepoDeps {
  return { repos: () => repos, readToken: async (name) => tokens[name] ?? null, github: () => gh };
}

describe("repository names", () => {
  it("keys owner/name case-insensitively, from a URL too, and refuses anything else", () => {
    expect(repoKey("Owner/Repo")).toBe("owner/repo");
    expect(repoKey("https://github.com/Owner/Repo.git")).toBe("owner/repo");
    for (const bad of ["owner", "owner/", "/repo", "a/b/c", "owner/..", "-x/repo", "owner/re po"]) expect(repoKey(bad)).toBeUndefined();
  });

  it("keeps a token under github-<owner>-<name> unless the entry names one, and says when that name won't do", () => {
    expect(repoCredentialName("owner/my.repo", {})).toBe("github-owner-my.repo");
    expect(repoCredentialName("owner/repo", { credential: "gh-x" })).toBe("gh-x");
    expect(repoCredentialName(`owner/${"r".repeat(60)}`, {})).toBeUndefined();
  });

  it("accepts ordinary branch names only, and a task's own branches are its prefix or its prefix and a -suffix", () => {
    for (const ok of ["main", "feature/x-1", "tomo/s3-ab12cd"]) expect(validBranchName(ok)).toBe(true);
    for (const bad of ["", "-x", "a..b", "a b", "x.lock", "a//b", "a/.b", "/a", "a/"]) expect(validBranchName(bad)).toBe(false);
    const prefix = pushPrefixFor("s3", "ab12cd");
    expect(prefix).toBe("tomo/s3-ab12cd");
    expect(isOwnBranch(prefix, prefix)).toBe(true);
    expect(isOwnBranch(prefix, `${prefix}-fix`)).toBe(true);
    for (const other of ["main", "tomo/s3-ab12c", `${prefix}x`, `${prefix}/x`, "tomo/s4-ab12cd"]) expect(isOwnBranch(prefix, other)).toBe(false);
  });
});

describe("managedAgents.repos in the config", () => {
  const { load } = configLoader("tomo-managed-repos-");
  it("reads each entry alone: read by default, write and allowUnprotected when given; a bad one is left out and reported", async () => {
    const { config, configIssues } = await load({
      managedAgents: {
        repos: {
          "Owner/Repo": { access: "write", allowUnprotected: true },
          "owner/docs": {},
          "owner/named": { credential: "my-token" },
          "not-a-repo": { access: "read" },
          "owner/bad": { access: "admin" },
          "owner/extra": { access: "read", token: "x" },
        },
      },
    });
    expect(config.managedAgents.repos).toEqual({
      "owner/repo": { access: "write", allowUnprotected: true },
      "owner/docs": { access: "read" },
      "owner/named": { access: "read", credential: "my-token" },
    });
    const issues = configIssues.join("\n");
    expect(issues).toContain("not-a-repo");
    expect(issues).toContain("owner/bad");
    expect(issues).toContain("owner/extra");
  });

  it("is empty by default", async () => {
    const { config } = await load({});
    expect(config.managedAgents.repos).toEqual({});
  });
});

describe("checkRepo (task_spawn repo)", () => {
  it("refuses a repository that is not on the list, saying how to add it", async () => {
    const r = await checkRepo(repoDeps(new FakeGitHub(), {}), "owner/repo");
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("managedAgents.repos") });
  });

  it("refuses when the keychain has no token, saying the name and the permissions to store", async () => {
    const r = await checkRepo(repoDeps(new FakeGitHub(), { "owner/repo": { access: "write" } }, {}), "Owner/Repo");
    expect(r.ok).toBe(false);
    const error = (r as { error: string }).error;
    expect(error).toContain('"github-owner-repo"');
    expect(error).toContain("request_credential");
    expect(error).toContain("Contents: Read and write");
    expect(error).toContain("Pull requests: Read and write");
    const read = await checkRepo(repoDeps(new FakeGitHub(), { "owner/repo": { access: "read" } }, {}), "owner/repo");
    expect((read as { error: string }).error).toContain("Contents: Read-only");
  });

  it("refuses a token that can't see the repository, a missing checkout branch, an archived repository", async () => {
    const gh = new FakeGitHub();
    const deps = repoDeps(gh, { "owner/repo": { access: "read" } });
    gh.push = false;
    gh.visible = false;
    expect(await checkRepo(deps, "owner/repo")).toMatchObject({ ok: false, error: expect.stringContaining("can't see") });
    gh.visible = true;
    expect(await checkRepo(deps, "owner/repo", "nope")).toMatchObject({ ok: false, error: expect.stringContaining('no branch "nope"') });
    expect(await checkRepo(deps, "owner/repo", "a..b")).toMatchObject({ ok: false, error: expect.stringContaining("not a branch name") });
    gh.archived = true;
    expect(await checkRepo(deps, "owner/repo")).toMatchObject({ ok: false, error: expect.stringContaining("archived") });
  });

  it("a read-only repository needs a token that can't push; a write one, a token that can", async () => {
    const gh = new FakeGitHub();
    gh.push = true;
    expect(await checkRepo(repoDeps(gh, { "owner/repo": { access: "read" } }), "owner/repo")).toMatchObject({ ok: false, error: expect.stringContaining("can push") });
    gh.push = false;
    expect(await checkRepo(repoDeps(gh, { "owner/repo": { access: "read" } }), "owner/repo"))
      .toEqual({ ok: true, repo: { name: "Owner/Repo", access: "read", checkout: "main", defaultBranch: "main", credential: "github-owner-repo" } });
    expect(await checkRepo(repoDeps(gh, { "owner/repo": { access: "write" } }), "owner/repo")).toMatchObject({ ok: false, error: expect.stringContaining("can't push") });
    gh.push = undefined;
    expect(await checkRepo(repoDeps(gh, { "owner/repo": { access: "write" } }), "owner/repo")).toMatchObject({ ok: false, error: expect.stringContaining("couldn't tell") });
  });

  it("a write repository whose default branch can't be read is refused (no starting point to compare)", async () => {
    const gh = new FakeGitHub();
    gh.branches.delete("main");
    expect(await checkRepo(repoDeps(gh, { "owner/repo": { access: "write", allowUnprotected: true } }), "owner/repo")).toMatchObject({ ok: false, error: expect.stringContaining("couldn't read") });
  });

  it("a write repository's default branch needs a pull-request ruleset the token's user can't bypass, unless the owner turned that check off", async () => {
    const gh = new FakeGitHub();
    const write = repoDeps(gh, { "owner/repo": { access: "write" } });
    // Classic protection alone: admins bypass it by default, and the token is the owner's.
    gh.rules = [];
    gh.branches.set("main", { sha: SHA_A, protected: true });
    expect(await checkRepo(write, "owner/repo")).toMatchObject({ ok: false, error: expect.stringContaining("has no ruleset that stops this token") });
    gh.rules = [{ type: "non_fast_forward", rulesetId: 1 }];
    gh.bypass = { 1: "never" };
    expect(await checkRepo(write, "owner/repo")).toMatchObject({ ok: false });
    // A pull-request rule the owner may bypass, or whose bypass can't be read, doesn't count.
    gh.rules = [{ type: "pull_request", rulesetId: 2 }];
    gh.bypass = { 2: "always" };
    expect(await checkRepo(write, "owner/repo")).toMatchObject({ ok: false });
    gh.bypass = {};
    expect(await checkRepo(write, "owner/repo")).toMatchObject({ ok: false });
    gh.rules = [{ type: "pull_request" }];
    expect(await checkRepo(write, "owner/repo")).toMatchObject({ ok: false });
    gh.rules = [{ type: "pull_request", rulesetId: 2 }];
    for (const ok of ["never", "pull_requests_only"]) {
      gh.bypass = { 2: ok };
      expect(await checkRepo(write, "owner/repo", "dev")).toEqual({
        ok: true,
        repo: { name: "Owner/Repo", access: "write", checkout: "dev", defaultBranch: "main", credential: "github-owner-repo", defaultHeadAtStart: SHA_A },
      });
    }
    gh.rules = [{ type: "update", rulesetId: 3 }];
    gh.bypass = { 3: "never" };
    expect(await checkRepo(write, "owner/repo")).toMatchObject({ ok: true });
    gh.rules = [];
    expect(await checkRepo(repoDeps(gh, { "owner/repo": { access: "write", allowUnprotected: true } }), "owner/repo")).toMatchObject({ ok: true });
  });
});

/** A write task's repository on its record, and the deps open_pr and the summary use. */
function taskRepo(gh: FakeGitHub, repo: Partial<ManagedRepoState> = {}): { deps: TaskRepoDeps; state: ManagedRepoState } {
  const state: ManagedRepoState = {
    name: "Owner/Repo", access: "write", checkout: "main", defaultBranch: "main", credential: "github-owner-repo",
    pushPrefix: "tomo/s3-ab12cd", defaultHeadAtStart: SHA_A, ...repo,
  };
  const deps: TaskRepoDeps = {
    ...repoDeps(gh, { "owner/repo": { access: "write" } }),
    repoOf: () => state,
    notePull: (_key, pr) => { (state.pullRequests ??= []).push(pr); },
    noteHead: (_key, head) => { (state.prHeads ??= []).push(head); },
  };
  return { deps, state };
}

const openPr = async (tool: TaskToolDefinition, args: Record<string, unknown>) => {
  const r = await tool.handler({ title: "Fix a typo", body: "One word.", ...args } as never, {});
  return { text: r.content.map((c) => c.text ?? "").join(""), isError: r.isError === true };
};

describe("open_pr", () => {
  it("is refused on a task with no repository it may push to", async () => {
    const gh = new FakeGitHub();
    for (const repo of [undefined, { access: "read" as const, pushPrefix: undefined }]) {
      const { deps } = taskRepo(gh, repo ?? {});
      const tool = openPrTool(repo ? deps : { ...deps, repoOf: () => undefined }, "task:s3");
      expect(await openPr(tool, { head: "tomo/s3-ab12cd" })).toMatchObject({ isError: true, text: expect.stringContaining("no repository it may push to") });
    }
    expect(gh.calls).toEqual([]);
  });

  it("takes only the task's own pushed branch as head, and another branch as base", async () => {
    const gh = new FakeGitHub();
    const tool = openPrTool(taskRepo(gh).deps, "task:s3");
    for (const head of ["main", "dev", "tomo/s4-ab12cd", "tomo/s3-ab12cdx"]) {
      expect(await openPr(tool, { head })).toMatchObject({ isError: true, text: expect.stringContaining("under your prefix") });
    }
    expect(await openPr(tool, { head: "tomo/s3-ab12cd", base: "tomo/s3-ab12cd" })).toMatchObject({ isError: true, text: expect.stringContaining("base must be another branch") });
    expect(await openPr(tool, { head: "tomo/s3-ab12cd", base: "tomo/s3-ab12cd-2" })).toMatchObject({ isError: true });
    // Not pushed yet.
    expect(await openPr(tool, { head: "tomo/s3-ab12cd" })).toMatchObject({ isError: true, text: expect.stringContaining("Push it first") });
    expect(gh.calls.some((c) => c.startsWith("createPull"))).toBe(false);
  });

  it("opens the pull request with the task's token, notes it, and answers a repeat with the one already open", async () => {
    const gh = new FakeGitHub();
    gh.branches.set("tomo/s3-ab12cd", { sha: SHA_B, protected: false });
    const { deps, state } = taskRepo(gh);
    const tool = openPrTool(deps, "task:s3");
    const first = await openPr(tool, { head: "tomo/s3-ab12cd" });
    expect(first).toEqual({ isError: false, text: expect.stringContaining("Opened: #7 https://github.com/Owner/Repo/pull/7 (tomo/s3-ab12cd → main)") });
    expect(state.pullRequests).toEqual([{ number: 7, url: "https://github.com/Owner/Repo/pull/7", head: "tomo/s3-ab12cd", base: "main" }]);
    const again = await openPr(tool, { head: "tomo/s3-ab12cd" });
    expect(again.text).toContain("Already open: #7");
    expect(gh.calls.filter((c) => c.startsWith("createPull"))).toEqual(["createPull tomo/s3-ab12cd->main"]);
    // Nothing but reads and the one create: no merge, no ref update, no other repository.
    expect(gh.calls.every((c) => /^(getBranch|openPulls|createPull) /.test(c))).toBe(true);
    expect(first.text).not.toContain(TOKEN);
  });

  it("says what GitHub said when it refuses, without the token", async () => {
    const gh = new FakeGitHub();
    gh.branches.set("tomo/s3-ab12cd-docs", { sha: SHA_B, protected: false });
    gh.failCreate = new GitHubError(403, "Resource not accessible by personal access token");
    const r = await openPr(openPrTool(taskRepo(gh).deps, "task:s3"), { head: "tomo/s3-ab12cd-docs", base: "dev" });
    expect(r).toEqual({ isError: true, text: "open_pr failed: GitHub said: Resource not accessible by personal access token (HTTP 403)." });
  });

  it("opens at most five per task", async () => {
    const gh = new FakeGitHub();
    const { deps, state } = taskRepo(gh);
    state.pullRequests = [1, 2, 3, 4, 5].map((n) => ({ number: n, url: `u${n}`, head: `tomo/s3-ab12cd-${n}`, base: "main" }));
    gh.branches.set("tomo/s3-ab12cd-6", { sha: SHA_B, protected: false });
    expect(await openPr(openPrTool(deps, "task:s3"), { head: "tomo/s3-ab12cd-6" })).toMatchObject({ isError: true, text: expect.stringContaining("5 pull requests") });
  });
});

describe("the report's repository lines", () => {
  it("names the pushed branches and pull requests, and says the default branch did not move", async () => {
    const gh = new FakeGitHub();
    gh.branches.set("tomo/s3-ab12cd", { sha: SHA_B, protected: false });
    const { deps, state } = taskRepo(gh, { pullRequests: [{ number: 7, url: "https://github.com/Owner/Repo/pull/7", head: "tomo/s3-ab12cd", base: "main" }] });
    const text = await repoSummary(deps, state);
    expect(text).toContain("[Tomo] Repository Owner/Repo (push allowed, checked out at main):");
    expect(text).toContain("- Branches pushed under its prefix tomo/s3-ab12cd: tomo/s3-ab12cd (it could push other branches too; Tomo doesn't see those)");
    expect(text).toContain("- Pull request #7: https://github.com/Owner/Repo/pull/7 (tomo/s3-ab12cd → main)");
    expect(text).toContain("- Default branch main: unchanged");
  });

  it("warns when the default branch moved while the task ran, and says so when GitHub can't be read", async () => {
    const gh = new FakeGitHub();
    gh.branches.set("main", { sha: SHA_B, protected: true });
    const { deps, state } = taskRepo(gh);
    const moved = await repoSummary(deps, state);
    expect(moved).toContain("WARNING: the default branch main moved while the task ran (aaaaaaa → bbbbbbb)");
    expect(moved).toContain("- Branches pushed under its prefix tomo/s3-ab12cd: none");
    const gone = await repoSummary({ ...deps, readToken: async () => null }, state);
    expect(gone).toContain("couldn't check the branches");
  });

  it("lists a pull request GitHub has for the task's branch even when the record missed it (a restart mid-call)", async () => {
    const gh = new FakeGitHub();
    gh.branches.set("tomo/s3-ab12cd", { sha: SHA_B, protected: false });
    gh.pulls.push({ number: 9, url: "https://github.com/Owner/Repo/pull/9", head: "tomo/s3-ab12cd", base: "main" });
    const { deps, state } = taskRepo(gh);
    expect(await repoSummary(deps, state)).toContain("- Pull request #9: https://github.com/Owner/Repo/pull/9 (tomo/s3-ab12cd → main)");
  });

  it("finds a PR whose answer was lost even after its branch was deleted, and says when there is no starting point to compare", async () => {
    const gh = new FakeGitHub();
    gh.pulls.push({ number: 11, url: "https://github.com/Owner/Repo/pull/11", head: "tomo/s3-ab12cd-x", base: "main" });
    const { deps, state } = taskRepo(gh, { prHeads: ["tomo/s3-ab12cd-x"], defaultHeadAtStart: undefined });
    const text = await repoSummary(deps, state);
    expect(text).toContain("- Pull request #11: https://github.com/Owner/Repo/pull/11");
    expect(text).toContain("no record of where the default branch main stood");
  });

  it("open_pr notes the head before creating, so a lost answer is recoverable", async () => {
    const gh = new FakeGitHub();
    gh.branches.set("tomo/s3-ab12cd", { sha: SHA_B, protected: false });
    gh.failCreate = new GitHubError(502, "Bad Gateway");
    const { deps, state } = taskRepo(gh);
    await openPr(openPrTool(deps, "task:s3"), { head: "tomo/s3-ab12cd" });
    expect(state.prHeads).toEqual(["tomo/s3-ab12cd"]);
  });

  it("warns when the default branch can't be read any more", async () => {
    const gh = new FakeGitHub();
    gh.branches.delete("main");
    const { deps, state } = taskRepo(gh);
    expect(await repoSummary(deps, state)).toContain("WARNING: Tomo couldn't read the default branch main");
  });

  it("task_finish carries them into the report; every other tool is the same object, and open_pr is added", async () => {
    const gh = new FakeGitHub();
    const { deps } = taskRepo(gh);
    const seen: string[] = [];
    const finish: TaskToolDefinition = { name: "task_finish", description: "d", inputSchema: {}, handler: (async (a: { report: string }) => { seen.push(a.report); return { content: [{ type: "text", text: "ok" }] }; }) as TaskToolDefinition["handler"] };
    const other: TaskToolDefinition = { name: "task_plan", description: "d", inputSchema: {}, handler: (async () => ({ content: [] })) as TaskToolDefinition["handler"] };
    const tools = withRepoTools([other, finish], "task:s3", deps);
    expect(tools.map((t) => t.name)).toEqual(["task_plan", "task_finish", "open_pr"]);
    expect(tools[0]).toBe(other);
    await tools[1].handler({ report: "Done." } as never, {});
    expect(seen[0]).toMatch(/^Done\.\n\n\[Tomo\] Repository Owner\/Repo/);
    // No repository: the report is left as it is.
    await withRepoTools([finish], "task:s3", { ...deps, repoOf: () => undefined })[0].handler({ report: "Plain." } as never, {});
    expect(seen[1]).toBe("Plain.");
  });
});

// ---------------------------------------------------------------------------
// End to end: the service, the backend, the fake platform and fake GitHub
// ---------------------------------------------------------------------------

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-managed-repos-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function harness(gh: FakeGitHub) {
  const store = new SubsessionStore(join(dir, "subsessions.json"), { strictTransitions: true });
  const api = new FakeManagedApi();
  const notes: string[] = [];
  const keychain: Record<string, string> = { "anthropic-managed": "sk-ant-api03-test-key-0123456789abcdef", "github-owner-repo": TOKEN };
  const repos: Record<string, ManagedRepoEntry> = { "owner/repo": { access: "write" } };
  const h = { store, api, notes } as { store: SubsessionStore; api: FakeManagedApi; notes: string[]; service: SubsessionService; backend: ManagedBackend };
  const taskRepos: TaskRepoDeps = {
    repos: () => repos,
    readToken: async (name) => keychain[name] ?? null,
    github: () => gh,
    repoOf: (key) => store.get(key.replace("task:", ""))?.remote?.repo,
    notePull: (key, pr) => store.update(key.replace("task:", ""), (r) => { if (r.remote?.repo) (r.remote.repo.pullRequests ??= []).push(pr); }),
    noteHead: (key, head) => store.update(key.replace("task:", ""), (r) => { if (r.remote?.repo) (r.remote.repo.prHeads ??= []).push(head); }),
  };
  const tools = (key: string) => withRepoTools(buildTaskSelfTools({ service: () => h.service, key, ownerMessages: "direct", managed: true }) as unknown as TaskToolDefinition[], key, taskRepos);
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
    config: () => ({ ...DEFAULT_SUBSESSIONS, ownerMessages: "direct", enabled: true }),
    runTaskTurn: async () => ({ ok: true }),
    sendToScope: async () => ({ ok: true }),
    noticeToScope: async (_to, text) => { notes.push(text); },
    noticeOwner: async (text) => { notes.push(text); },
    queuePendingNote: (_key, note) => { notes.push(note); return true; },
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

/** The agent: pushes its branch (GitHub sees it), opens a pull request, then finishes. */
function pushingAgent(gh: FakeGitHub) {
  return (api: FakeManagedApi, s: FakeSession, sent: ManagedEvent) => {
    const start = (s.events.find((e) => e.type === "user.message") as { content?: Array<{ text: string }> } | undefined)?.content?.[0]?.text ?? "";
    const prefix = /push branches named (tomo\/s\d+-[0-9a-f]{6})/.exec(start)?.[1] ?? "none";
    if (sent.type === "user.message") {
      api.emit(s.id, { type: "session.status_running" });
      gh.branches.set(prefix, { sha: SHA_B, protected: false });
      const call = api.emit(s.id, { type: "agent.custom_tool_use", name: "open_pr", input: { title: "Fix a typo", body: "One word.", head: prefix } });
      api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [call.id] } });
    } else if (sent.type === "user.custom_tool_result") {
      const answered = (sent as { custom_tool_use_id: string }).custom_tool_use_id;
      const finished = s.events.some((e) => e.type === "agent.custom_tool_use" && e.name === "task_finish" && e.id === answered);
      api.emit(s.id, { type: "session.status_running" });
      if (finished) {
        api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
      } else {
        const fin = api.emit(s.id, { type: "agent.custom_tool_use", name: "task_finish", input: { report: "Fixed the typo." } });
        api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [fin.id] } });
      }
    }
  };
}

describe("a cloud task on a repository, end to end", () => {
  it("mounts it with the token, pushes under its prefix, opens the PR through Tomo, and the token is nowhere else", async () => {
    const lines: string[] = [];
    for (const level of ["trace", "debug", "info", "warn", "error", "fatal"] as const) {
      vi.spyOn(log, level).mockImplementation(((...args: unknown[]) => { lines.push(JSON.stringify(args)); }) as never);
    }
    for (const level of ["log", "info", "debug", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    }
    const gh = new FakeGitHub();
    const h = harness(gh);
    h.api.script = pushingAgent(gh);
    h.service.start();
    const checked = await checkRepo(h.taskRepos, "owner/repo");
    expect(checked.ok).toBe(true);
    const r = h.service.spawn("dm:owner", { title: "Fix a typo", brief: "Fix the typo in the README.", backend: "managed", repo: (checked as { repo: never }).repo });
    expect(r.ok).toBe(true);
    await vi.waitFor(() => expect(h.store.get("s1")).toMatchObject({ status: "finished", reportDelivered: true }), { timeout: 3_000 });

    const prefix = h.store.get("s1")!.remote!.repo!.pushPrefix!;
    expect(prefix).toMatch(/^tomo\/s1-[0-9a-f]{6}$/);
    // The one place the token goes: the session's repository resource.
    const session = [...h.api.sessions.values()][0];
    expect((session as unknown as { createParams: { resources: unknown } }).createParams.resources).toEqual([
      { type: "github_repository", url: "https://github.com/Owner/Repo", authorization_token: TOKEN, checkout: { type: "branch", name: "main" } },
    ]);
    // The start message says where it may push, and the PR was opened from there.
    const start = (session.events.find((e) => e.type === "user.message") as { content: Array<{ text: string }> }).content[0].text;
    expect(start).toContain(`Repository: Owner/Repo is cloned at /workspace/Repo, checked out at main.`);
    expect(start).toContain(`You may push branches named ${prefix}`);
    expect(gh.calls).toContain(`createPull ${prefix}->main`);
    // The report carries the branch and the link.
    const report = h.store.get("s1")!.report!;
    expect(report).toMatch(/^Fixed the typo\.\n\n\[Tomo\] Repository Owner\/Repo/);
    expect(report).toContain(`- Branches pushed under its prefix ${prefix}: ${prefix}`);
    expect(report).toContain(`- Pull request #7: https://github.com/Owner/Repo/pull/7 (${prefix} → main)`);
    expect(h.store.get("s1")!.remote!.repo!.pullRequests).toEqual([{ number: 7, url: "https://github.com/Owner/Repo/pull/7", head: prefix, base: "main" }]);

    // Nowhere else: not a message or tool result sent, not the agent, not the record on disk, not a log line, not the environment.
    const createdElsewhere = { ...(session as unknown as { createParams: Record<string, unknown> }).createParams, resources: undefined };
    const everywhere = [
      JSON.stringify(h.api.sent), JSON.stringify(h.api.agents), JSON.stringify(createdElsewhere), JSON.stringify(session.events),
      readFileSync(join(dir, "subsessions.json"), "utf8"), lines.join("\n"), h.notes.join("\n"), JSON.stringify(process.env),
    ];
    for (const text of everywhere) expect(text).not.toContain(TOKEN);
    expect(lines.length).toBeGreaterThan(0);
  });

  it("a read-only repository is mounted for reading: no push prefix, and open_pr is refused", async () => {
    const gh = new FakeGitHub();
    gh.push = false;
    const h = harness(gh);
    h.repos["owner/repo"] = { access: "read" };
    h.api.script = (api, s, sent) => {
      if (sent.type === "user.message") {
        api.emit(s.id, { type: "session.status_running" });
        api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
      }
    };
    h.service.start();
    const r = h.service.spawn("dm:owner", {
      title: "Read", brief: "Read the code.", backend: "managed",
      repo: { name: "Owner/Repo", access: "read", checkout: "dev", defaultBranch: "main", credential: "github-owner-repo" },
    });
    expect(r.ok).toBe(true);
    await vi.waitFor(() => expect(h.api.sent.some((s) => s.event.type === "user.message")).toBe(true), { timeout: 3_000 });
    expect(h.store.get("s1")!.remote!.repo).toEqual({ name: "Owner/Repo", access: "read", checkout: "dev", defaultBranch: "main", credential: "github-owner-repo" });
    const start = (h.api.sent.find((s) => s.event.type === "user.message")!.event as { content: Array<{ text: string }> }).content[0].text;
    expect(start).toContain("It is read-only for this task: don't push");
    const open = h.backend["deps"].tools("task:s1").find((t) => t.name === "open_pr")!;
    expect(await openPr(open, { head: "tomo/s1-000000" })).toMatchObject({ isError: true, text: expect.stringContaining("no repository it may push to") });
  });

  it("a task whose token left the keychain fails to start instead of mounting the repository without it", async () => {
    const gh = new FakeGitHub();
    const h = harness(gh);
    gh.push = false;
    h.repos["owner/repo"] = { access: "read" };
    delete h.keychain["github-owner-repo"];
    h.service.start();
    h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed", repo: { name: "Owner/Repo", access: "read", checkout: "main", defaultBranch: "main", credential: "github-owner-repo" } });
    await vi.waitFor(() => expect(JSON.stringify(h.store.get("s1"))).toContain("no GitHub token in the keychain under \\\"github-owner-repo\\\""), { timeout: 3_000 });
    expect(h.api.calls).not.toContain("createSession");
  });

  it("checks the repository again when the session is made: a replaced token, a changed or removed entry are not mounted", async () => {
    const gh = new FakeGitHub();
    const h = harness(gh);
    const repo = { name: "Owner/Repo", access: "read" as const, checkout: "main", defaultBranch: "main", credential: "github-owner-repo" };
    h.repos["owner/repo"] = { access: "read" };
    // Spawned with a read-only token; by the first turn, one that can push is in its place.
    gh.push = true;
    expect(await mountToken(h.taskRepos, repo)).toMatchObject({ ok: false, error: expect.stringContaining("can push to Owner/Repo, which is listed as read") });
    gh.push = false;
    expect(await mountToken(h.taskRepos, repo)).toEqual({ ok: true, token: TOKEN });
    h.repos["owner/repo"] = { access: "write" };
    expect(await mountToken(h.taskRepos, repo)).toMatchObject({ ok: false, error: expect.stringContaining("changed since the task was spawned") });
    delete h.repos["owner/repo"];
    expect(await mountToken(h.taskRepos, repo)).toMatchObject({ ok: false, error: expect.stringContaining("no longer on the cloud tasks' repository list") });
    h.repos["owner/repo"] = { access: "read" };
    gh.push = undefined;
    await expect(mountToken(h.taskRepos, repo)).rejects.toThrow("couldn't tell");
    // A write repository: the ruleset is checked again as the token now sees it.
    const write = { ...repo, access: "write" as const, pushPrefix: "tomo/s9-abcdef", defaultHeadAtStart: SHA_A };
    h.repos["owner/repo"] = { access: "write" };
    gh.push = true;
    expect(await mountToken(h.taskRepos, write)).toEqual({ ok: true, token: TOKEN });
    gh.bypass = { 1: "always" };
    expect(await mountToken(h.taskRepos, write)).toMatchObject({ ok: false, error: expect.stringContaining("no longer under a ruleset") });
    h.repos["owner/repo"] = { access: "write", allowUnprotected: true };
    expect(await mountToken(h.taskRepos, write)).toMatchObject({ ok: true });
    gh.bypass = { 1: "never" };
    h.repos["owner/repo"] = { access: "read" };
    // End to end: the swapped token stops the session from being made at all.
    gh.push = true;
    h.service.start();
    h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed", repo });
    await vi.waitFor(() => expect(JSON.stringify(h.store.get("s1"))).toContain("which is listed as read"), { timeout: 3_000 });
    expect(h.api.calls).not.toContain("createSession");
  });

  it("an error from the session's create call never carries the token into the record", async () => {
    const gh = new FakeGitHub();
    const h = harness(gh);
    h.api.createSession = async () => { throw new Error(`400 invalid resources: authorization_token ${TOKEN} was rejected`); };
    h.service.start();
    h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed", repo: { name: "Owner/Repo", access: "write", checkout: "main", defaultBranch: "main", credential: "github-owner-repo" } });
    await vi.waitFor(() => expect(JSON.stringify(h.store.get("s1"))).toContain("was rejected"), { timeout: 3_000 });
    expect(readFileSync(join(dir, "subsessions.json"), "utf8")).not.toContain(TOKEN);
  });

  it("a repository is only for a cloud task", () => {
    const h = harness(new FakeGitHub());
    h.service.start();
    expect(h.service.spawn("dm:owner", { title: "t", brief: "b", repo: { name: "Owner/Repo", access: "read", checkout: "main", defaultBranch: "main", credential: "c" } }))
      .toMatchObject({ ok: false, error: expect.stringContaining("only for a cloud task") });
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
      ownerMessages: () => [{ text: "run it in the cloud", at: Date.now(), channel: "imessage" }],
      managedReady: async () => undefined,
      managedRepo: async (...args) => { checkedWith = args; return answer; },
    }).find((t) => t.name === "task_spawn")!;
    const call = async (args: Record<string, unknown>) => (await spawnTool.handler({ title: "t", brief: "b", ...args } as never, {})).content[0].text;
    expect(await call({ repo: "owner/repo" })).toContain("only for backend");
    expect(await call({ backend: "managed", branch: "dev" })).toContain("branch needs repo");
    expect(await call({ backend: "managed", repo: "owner/repo", branch: "dev" })).toContain("not on the cloud tasks' repository list");
    expect(checkedWith).toEqual(["owner/repo", "dev"]);
    expect(h.store.list()).toHaveLength(0);
    answer = { ok: true, repo: { name: "Owner/Repo", access: "write", checkout: "dev", defaultBranch: "main", credential: "github-owner-repo", defaultHeadAtStart: SHA_A } as never };
    const text = await call({ backend: "managed", repo: "owner/repo", branch: "dev" });
    expect(text).toMatch(/Owner\/Repo is mounted at dev; it may push branches under tomo\/s1-[0-9a-f]{6} and open a pull request/);
    expect(h.store.get("s1")!.remote!.repo).toMatchObject({ name: "Owner/Repo", access: "write", checkout: "dev", pushPrefix: expect.stringMatching(/^tomo\/s1-/) });
  });
});

describe("the record keeps the repository whole or not at all", () => {
  it("drops a write repository with no push prefix after a reload, and keeps a good one with its pull requests", () => {
    const path = join(dir, "subsessions.json");
    const store = new SubsessionStore(path, { strictTransitions: true });
    const repo = { name: "Owner/Repo", access: "write" as const, checkout: "main", defaultBranch: "main", credential: "github-owner-repo", defaultHeadAtStart: SHA_A };
    store.create({ parentKey: "dm:o", title: "a", brief: "b", managed: { budgetCents: 100, repo: { ...repo, pushPrefix: (id) => `tomo/${id}-abcdef` } } });
    store.create({ parentKey: "dm:o", title: "a", brief: "b", managed: { budgetCents: 100, repo } });
    store.update("s1", (r) => { r.remote!.repo!.pullRequests = [{ number: 1, url: "u", head: "tomo/s1-abcdef", base: "main" }]; });
    const reread = new SubsessionStore(path, { strictTransitions: true });
    expect(reread.get("s1")!.remote!.repo).toEqual({ ...repo, pushPrefix: "tomo/s1-abcdef", pullRequests: [{ number: 1, url: "u", head: "tomo/s1-abcdef", base: "main" }] });
    expect(reread.get("s2")!.remote!.repo).toBeUndefined();
  });
});

describe("pull request lookups", () => {
  it("read every page", async () => {
    const urls: string[] = [];
    const fetchFake = (async (url: string) => {
      urls.push(url);
      const page = Number(new URL(url).searchParams.get("page"));
      const rows = Array.from({ length: page === 1 ? 100 : 3 }, (_, i) => ({ number: page * 1000 + i, html_url: "u", head: { ref: "h" }, base: { ref: "main" } }));
      return new Response(JSON.stringify(rows), { status: 200 });
    }) as unknown as typeof fetch;
    const pulls = await createGitHubApi(TOKEN, fetchFake).pullsFrom("owner/repo", "tomo/s3-ab12cd");
    expect(pulls).toHaveLength(103);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("per_page=100&page=1");
  });
});

describe("the push probe", () => {
  const probe = (status: number, body: unknown) => createGitHubApi(TOKEN, (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch).canPush("owner/repo");
  it("is yes on 422, no only on GitHub's own refusal, and unknown otherwise (a rate limit is a 403 too)", async () => {
    expect(await probe(422, { message: "Object does not exist" })).toBe(true);
    expect(await probe(403, { message: "Resource not accessible by personal access token" })).toBe(false);
    expect(await probe(403, { message: "You have exceeded a secondary rate limit." })).toBeUndefined();
    expect(await probe(404, { message: "Not Found" })).toBeUndefined();
    expect(await probe(500, {})).toBeUndefined();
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
    const fetchFake = (async (_url: unknown, init?: { body?: unknown }) => {
      bodies.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ id: "sesn_1", type: "session", status: "idle" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const api = createSdkManagedApi({ apiKey: "sk-ant-api03-test-key-0123456789abcdef", fetch: fetchFake });
    await api.createSession({
      agent: "agent_1", environment_id: "env_1",
      resources: [{ type: "github_repository", url: "https://github.com/Owner/Repo", authorization_token: TOKEN }],
    } as never);
    expect(bodies.join("")).toContain(TOKEN);
    expect(printed.join("\n")).not.toContain(TOKEN);
  });
});
