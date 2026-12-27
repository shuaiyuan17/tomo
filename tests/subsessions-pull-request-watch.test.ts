/** Asking gh / glab about a task's pull requests (pull-request-client.ts), and when (pull-request-watch.ts). */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { githubStatus, gitlabStatus, PullRequestClient, runTool, type PullRequestAnswer, type PullRequestStatus, type RunTool } from "../src/agent/subsessions/pull-request-client.js";
import { parsePullRequestUrl, type PullRequestRef } from "../src/agent/subsessions/pull-request-refs.js";
import { CI_RUNNING_MS, CLOCK_SKEW_MS, MAX_ASKING, OPEN_MS, PullRequestWatch, RETRY_MS, UNSURE_SKEW_MS, UNWATCHED_MS, VIEWED_MS } from "../src/agent/subsessions/pull-request-watch.js";
import type { SubsessionRecord } from "../src/agent/subsessions/types.js";

const url = (n: number) => `https://github.com/acme/app/pull/${n}`;
const gh = parsePullRequestUrl(url(12))!;
const gl = parsePullRequestUrl("https://gitlab.example.com/group/sub/app/-/merge_requests/34")!;

const github = (pr: Record<string, unknown>, checks?: string) => ({ data: { repository: { pullRequest: {
  title: "Add a thing", state: "OPEN", isDraft: false, createdAt: "2026-12-01T00:00:00Z", viewerDidAuthor: true, additions: 4, deletions: 2,
  commits: { nodes: [{ commit: { statusCheckRollup: checks ? { state: checks } : null } }] }, ...pr } } } });
const gitlab = (mr: Record<string, unknown>, pipeline?: string) => ({ data: { currentUser: { username: "me" }, project: { mergeRequest: {
  title: "Add a thing", state: "opened", draft: false, createdAt: "2026-12-01T00:00:00Z", author: { username: "me" }, diffStatsSummary: { additions: 4, deletions: 2 },
  headPipeline: pipeline ? { status: pipeline } : null, ...mr } } } });

describe("what the host says", () => {
  const rest = { title: "Add a thing", additions: 4, deletions: 2, createdAt: Date.parse("2026-12-01T00:00:00Z"), mine: true as const };
  it.each<[string, unknown, Partial<PullRequestStatus>]>([
    ["open, passed", github({}, "SUCCESS"), { state: "open", ci: "passed" }],
    ["open, running", github({}, "PENDING"), { state: "open", ci: "running" }],
    ["open, expected", github({}, "EXPECTED"), { state: "open", ci: "running" }],
    ["open, failed", github({}, "FAILURE"), { state: "open", ci: "failed" }],
    ["open, errored", github({}, "ERROR"), { state: "open", ci: "failed" }],
    ["open, no checks", github({}), { state: "open" }],
    ["draft", github({ isDraft: true }, "SUCCESS"), { state: "draft", ci: "passed" }],
    ["merged: its checks no longer matter", github({ state: "MERGED" }, "FAILURE"), { state: "merged" }],
    ["closed", github({ state: "CLOSED", isDraft: true }, "FAILURE"), { state: "closed" }],
  ])("GitHub: %s", (_name, answer, status) => { expect(githubStatus(answer)).toEqual({ ...rest, ...status }); });

  it.each<[string, unknown, Partial<PullRequestStatus>]>([
    ["open, passed", gitlab({}, "SUCCESS"), { state: "open", ci: "passed" }],
    ["open, running", gitlab({}, "RUNNING"), { state: "open", ci: "running" }],
    ["open, waiting", gitlab({}, "WAITING_FOR_RESOURCE"), { state: "open", ci: "running" }],
    ["open, failed", gitlab({}, "FAILED"), { state: "open", ci: "failed" }],
    ["open, canceled", gitlab({}, "CANCELED"), { state: "open", ci: "failed" }],
    ["open, skipped: says nothing", gitlab({}, "SKIPPED"), { state: "open" }],
    ["draft", gitlab({ draft: true }), { state: "draft" }],
    ["merging", gitlab({ state: "locked" }), { state: "open" }],
    ["merged", gitlab({ state: "merged" }, "SUCCESS"), { state: "merged" }],
    ["closed", gitlab({ state: "closed" }), { state: "closed" }],
  ])("GitLab: %s", (_name, answer, status) => { expect(gitlabStatus(answer)).toEqual({ ...rest, ...status }); });

  it("another account's is not mine, nor one whose author is not said", () => {
    for (const answer of [githubStatus(github({ viewerDidAuthor: false })), gitlabStatus(gitlab({ author: { username: "them" } })), gitlabStatus({ data: { project: gitlab({ author: null }).data.project } })]) {
      expect(answer).toMatchObject({ state: "open" });
      expect(answer).not.toHaveProperty("mine");
    }
  });

  it("an answer of another shape is no status, and an odd field is left out", () => {
    for (const answer of [undefined, null, "x", {}, { data: null }, { data: { repository: { pullRequest: null } } }, github({ state: "NEW" })]) expect(githubStatus(answer)).toBeUndefined();
    for (const answer of [undefined, { data: { project: null } }, gitlab({ state: 3 })]) expect(gitlabStatus(answer)).toBeUndefined();
    expect(githubStatus(github({ title: 3, additions: -1, createdAt: "soon", viewerDidAuthor: "yes", commits: null }))).toEqual({ state: "open" });
  });

  it("a title is one plain line, cut to a length", () => {
    expect(githubStatus(github({ title: "a\n‮b\u0007 <b>c</b>" }))?.title).toBe("a b <b>c</b>");
    expect(Array.from(githubStatus(github({ title: "x".repeat(5000) }))!.title!)).toHaveLength(201);
    expect(githubStatus(github({ title: " \n " }))).not.toHaveProperty("title");
  });
});

describe("the client", () => {
  it("asks only a host its tool is signed in to, with plain arguments, and remembers that for a while", async () => {
    let now = 0;
    const run = vi.fn<RunTool>(async (_tool, args) => args[0] === "auth" ? { code: 0, stdout: "" } : { code: 0, stdout: JSON.stringify(github({}, "SUCCESS")) });
    const client = new PullRequestClient(run, () => now);
    expect(await client.status(gh)).toMatchObject({ ok: true, status: { state: "open", ci: "passed" } });
    expect(run.mock.calls[0]).toEqual(["gh", ["auth", "token", "--hostname", "github.com"], { output: false }]);
    expect(run.mock.calls[1][0]).toBe("gh");
    expect(run.mock.calls[1][1]).toEqual(["api", "graphql", "--hostname", "github.com", "-f", expect.stringMatching(/^query=query\(/), "-f", "owner=acme", "-f", "repo=app", "-F", "number=12"]);
    await client.status(gh);
    expect(run).toHaveBeenCalledTimes(3);
    now += 60 * 60_000;
    await client.status(gh);
    expect(run).toHaveBeenCalledTimes(5);
  });

  it("asks glab for a merge request, by its project's full path", async () => {
    const run = vi.fn<RunTool>(async (_tool, args) => args[0] === "auth" ? { code: 0, stdout: "" } : { code: 0, stdout: JSON.stringify(gitlab({})) });
    expect(await new PullRequestClient(run).status(gl)).toMatchObject({ ok: true });
    expect(run.mock.calls[0].slice(0, 2)).toEqual(["glab", ["auth", "status", "--hostname", "gitlab.example.com"]]);
    expect(run.mock.calls[1][1]).toEqual(["api", "graphql", "--hostname", "gitlab.example.com", "-f", expect.stringMatching(/^query=/), "-f", "path=group/sub/app", "-f", "iid=34"]);
  });

  it("sends nothing to a host it is not signed in to", async () => {
    const run = vi.fn<RunTool>(async () => ({ code: 1, stdout: "" }));
    expect(await new PullRequestClient(run).status(gl)).toEqual({ ok: false, reason: "unavailable" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each<[string, { code: number | null; stdout: string }]>([
    ["the tool failed", { code: 1, stdout: JSON.stringify(github({})) }], ["it was killed", { code: null, stdout: "" }],
    ["no such pull request", { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: null } } }) }], ["not JSON", { code: 0, stdout: "<html>" }],
  ])("%s: no status", async (_name, answer) => {
    const run: RunTool = async (_tool, args) => args[0] === "auth" ? { code: 0, stdout: "" } : answer;
    expect(await new PullRequestClient(run).status(gh)).toEqual({ ok: false, reason: "failed" });
  });

  describe("with real processes", () => {
    let dir = "";
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-gh-")); vi.stubEnv("PATH", `${dir}:/usr/bin:/bin`); });
    afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

    it("a machine without the tool gives no status and throws nothing", async () => {
      vi.stubEnv("PATH", dir);
      expect(await new PullRequestClient().status(gh)).toEqual({ ok: false, reason: "unavailable" });
    });

    it("a tool whose own child holds the output open is given up on in time", async () => {
      // The child holds the output for 3 s, fifteen times the deadline, and then leaves a mark: given up on
      // in time, the call returned without it. An order, not a budget: it holds however slow the machine.
      // The child is one process with this test's folder in its arguments, so it can be found and killed
      // whether or not it got as far as anything else.
      const finished = join(dir, "holder-finished");
      const holder = `setTimeout(() => require("node:fs").writeFileSync(process.argv[1], ""), 3_000)`;
      writeFileSync(join(dir, "gh"), `#!/bin/sh\n"${process.execPath}" -e '${holder}' "${finished}" &\nwait\necho late\n`);
      chmodSync(join(dir, "gh"), 0o755);
      try {
        expect(await runTool(200)("gh", ["x"], { output: true })).toEqual({ code: null, stdout: "" });
        expect(existsSync(finished)).toBe(false);
      } finally {
        spawnSync("pkill", ["-KILL", "-f", dir]);
      }
    });

    it("hands the tool no token or host from the environment that it would send to the link's host", async () => {
      vi.stubEnv("GH_ENTERPRISE_TOKEN", "secret-1"); vi.stubEnv("GITLAB_TOKEN", "secret-2"); vi.stubEnv("GH_HOST", "other.example.com");
      writeFileSync(join(dir, "gh"), `#!/bin/sh\n[ "$1" = auth ] && exit 0\nenv > "${dir}/env"; pwd > "${dir}/pwd"\ncat <<'EOF'\n${JSON.stringify(github({}, "PENDING"))}\nEOF\n`);
      chmodSync(join(dir, "gh"), 0o755);
      expect(await new PullRequestClient().status(gh)).toMatchObject({ ok: true, status: { ci: "running" } });
      const env = readFileSync(join(dir, "env"), "utf8");
      expect(env).not.toMatch(/secret-|other\.example/);
      expect(env).toContain("GH_PROMPT_DISABLED=1");
      expect(readFileSync(join(dir, "pwd"), "utf8").trim()).toBe("/");
    });
  });
});

describe("the watch", () => {
  beforeEach(() => { vi.useFakeTimers({ now: 1_000_000_000 }); });
  afterEach(() => { vi.useRealTimers(); });

  const task = (extra: Partial<SubsessionRecord> = {}, ...numbers: number[]): SubsessionRecord => ({
    id: "s1", status: "finished", openedPullRequests: (numbers.length ? numbers : [12]).map((n) => ({ url: url(n), at: Date.now() })), ...extra }) as SubsessionRecord;
  const open = (extra: Partial<PullRequestStatus> = {}): PullRequestAnswer => ({ ok: true, status: { state: "open", title: "T", additions: 1, deletions: 2, createdAt: 2_000_000_000, ...extra } });

  function watch(tasks: SubsessionRecord[], answer: (ref: PullRequestRef) => PullRequestAnswer | Promise<PullRequestAnswer>) {
    const status = vi.fn(async (ref: PullRequestRef) => answer(ref));
    const changed = vi.fn();
    const notTheTasks = vi.fn((id: string, gone: string) => { const t = tasks.find((x) => x.id === id)!; t.openedPullRequests = t.openedPullRequests!.filter((p) => p.url !== gone); });
    return { status, changed, notTheTasks, watch: new PullRequestWatch({ tasks: () => tasks, client: { status }, changed, notTheTasks }) };
  }
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it("shows the link alone until the host has answered, then what it said, and tells the page once", async () => {
    const t = task();
    const w = watch([t], () => open({ ci: "passed" }));
    expect(w.watch.view(t)).toEqual([{ url: url(12), provider: "github", number: 12 }]);
    w.watch.viewed();
    expect(w.status).not.toHaveBeenCalled(); // never in the request itself
    await pass(0);
    expect(w.watch.view(t)).toEqual([{ url: url(12), provider: "github", number: 12, state: "open", ci: "passed", title: "T", additions: 1, deletions: 2 }]);
    await pass(OPEN_MS);
    expect(w.status).toHaveBeenCalledTimes(2);
    expect(w.changed).toHaveBeenCalledTimes(1);
  });

  it("asks more often while the checks run, and stops when nobody looks any more", async () => {
    const w = watch([task()], () => open({ ci: "running" }));
    w.watch.viewed();
    await pass(0);
    await pass(CI_RUNNING_MS);
    expect(w.status).toHaveBeenCalledTimes(2);
    await pass(VIEWED_MS);
    const asked = w.status.mock.calls.length;
    await pass(60 * 60_000);
    expect(w.status).toHaveBeenCalledTimes(asked);
    expect(vi.getTimerCount()).toBe(0);
    w.watch.viewed();
    await pass(0);
    expect(w.status).toHaveBeenCalledTimes(asked + 1);
  });

  it("never asks about an ended task while nobody looks, and rarely about one at work", async () => {
    const ended = watch([task(), task({ status: "waiting", waitingOn: "owner" })], () => open());
    ended.watch.noted();
    await pass(60 * 60_000);
    expect(ended.status).not.toHaveBeenCalled();
    const active = watch([task({ status: "active" })], () => open({ ci: "running" }));
    active.watch.noted();
    await pass(0);
    expect(active.status).toHaveBeenCalledTimes(1);
    await pass(UNWATCHED_MS - 1);
    expect(active.status).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(active.status).toHaveBeenCalledTimes(2);
  });

  it.each(["merged", "closed"] as const)("asks no more once it is %s", async (state) => {
    const w = watch([task({ status: "active" })], () => open({ state }));
    w.watch.viewed();
    await pass(0);
    for (let i = 0; i < 20; i++) { w.watch.viewed(); await pass(60_000); }
    expect(w.status).toHaveBeenCalledTimes(1);
  });

  it("asks ever more rarely when it fails, keeping what was known, and throws nothing", async () => {
    const t = task();
    let fail = false;
    const w = watch([t], () => { if (fail) throw new Error("boom"); return open({ ci: "passed" }); });
    const look = async (ms: number) => { for (let left = ms; left > 0; left -= 30_000) { w.watch.viewed(); await pass(Math.min(left, 30_000)); } };
    w.watch.viewed();
    await pass(0);
    fail = true;
    await look(OPEN_MS);
    expect(w.status).toHaveBeenCalledTimes(2);
    await look(RETRY_MS);
    expect(w.status).toHaveBeenCalledTimes(3);
    await look(RETRY_MS);
    expect(w.status).toHaveBeenCalledTimes(3);
    await look(RETRY_MS);
    expect(w.status).toHaveBeenCalledTimes(4);
    await look(24 * 60 * 60_000);
    expect(w.status.mock.calls.length).toBeLessThan(60);
    expect(w.watch.view(t)[0]).toMatchObject({ state: "open", ci: "passed" });
    expect(w.changed).toHaveBeenCalledTimes(1);
  });

  it("asks about a few at a time, and gets to all of them", async () => {
    const waiting: Array<() => void> = [];
    const w = watch([task({}, 1, 2, 3, 4, 5)], () => new Promise((resolve) => { waiting.push(() => resolve(open())); }));
    w.watch.viewed();
    await pass(0);
    expect(w.status).toHaveBeenCalledTimes(MAX_ASKING);
    waiting.shift()!();
    await pass(0);
    expect(w.status).toHaveBeenCalledTimes(MAX_ASKING + 1);
    while (waiting.length) { waiting.shift()!(); await pass(0); }
    expect(new Set(w.status.mock.calls.map(([ref]) => ref.number))).toEqual(new Set([1, 2, 3, 4, 5]));
  });

  it("takes one off the task that was there before the task's command ran", async () => {
    const t = task({}, 12, 13);
    const w = watch([t], (ref) => open({ createdAt: Date.now() - (ref.number === 12 ? CLOCK_SKEW_MS + 1000 : 1000) }));
    w.watch.viewed();
    await pass(0);
    expect(w.notTheTasks.mock.calls).toEqual([["s1", url(12)]]);
    expect(w.watch.view(t).map((p) => p.number)).toEqual([13]);
  });

  it("an unsure one is shown only once the host says this account created it during the call, and is taken off otherwise", async () => {
    const t = task();
    t.openedPullRequests = [{ url: url(12), at: Date.now(), unsure: true }, { url: url(13), at: Date.now(), unsure: true }, { url: url(14), at: Date.now(), unsure: true }, { url: url(15), at: Date.now(), unsure: true }];
    const w = watch([t], (ref) => ref.number === 14 ? { ok: false, reason: "failed" } : open({ ...(ref.number === 15 ? {} : { mine: true }), createdAt: Date.now() - (ref.number === 12 ? UNSURE_SKEW_MS + 1000 : 1000) }));
    expect(w.watch.view(t)).toEqual([]);
    w.watch.viewed();
    await pass(0);
    expect(w.notTheTasks.mock.calls).toEqual([["s1", url(12)], ["s1", url(15)]]);
    expect(w.watch.view(t).map((p) => p.number)).toEqual([13]);
  });

  it("a table that cannot be read is looked at again later", async () => {
    const tasks = vi.fn<() => SubsessionRecord[]>(() => { throw new Error("unreadable"); });
    const w = new PullRequestWatch({ tasks, client: { status: async () => open() }, changed: () => {}, notTheTasks: () => {} });
    w.viewed();
    await pass(0);
    expect(tasks).toHaveBeenCalledTimes(1);
    await pass(RETRY_MS);
    expect(tasks).toHaveBeenCalledTimes(2);
    w.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("says once that a host gives no answer, however many of its pull requests come and go", async () => {
    const { log } = await import("../src/logger.js");
    const info = vi.spyOn(log, "info").mockImplementation(() => undefined as never);
    const w = watch([task({}, 1, 2)], (ref) => ref.number === 1 ? open() : { ok: false, reason: "failed" });
    for (let i = 0; i < 120; i++) { w.watch.viewed(); await pass(60_000); }
    expect(info).toHaveBeenCalledTimes(1);
    info.mockRestore();
  });
});
