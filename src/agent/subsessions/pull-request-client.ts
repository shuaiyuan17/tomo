/**
 * Asks GitHub or GitLab about one pull request, through the `gh` / `glab`
 * this machine is signed in with (never a token of Tomo's own).
 *
 * - A host is asked only when its tool has a login for it. The link comes
 *   from a command's output, so its host is not to be trusted: without that
 *   check `gh` and `glab` would send a request to any host they are given.
 * - Arguments go as an array, never through a shell.
 * - One GraphQL query each, so the answer is small whatever the pull request
 *   holds, and a GitHub pull request's checks come as one verdict.
 */
import { spawn } from "node:child_process";
import { childEnv } from "../../child-env.js";
import type { PullRequestProvider, PullRequestRef } from "./pull-request-refs.js";

export interface PullRequestStatus {
  state: "open" | "draft" | "merged" | "closed";
  ci?: "running" | "passed" | "failed";
  title?: string;
  additions?: number;
  deletions?: number;
  /** When it was created (Unix ms). */
  createdAt?: number;
  /** Set when its author is who this machine's `gh` / `glab` is signed in as. */
  mine?: true;
}

/** `unavailable`: the tool is missing or not signed in to this host, so nothing was asked. */
export type PullRequestAnswer = { ok: true; status: PullRequestStatus } | { ok: false; reason: "unavailable" | "failed" };

/** One run of a tool: its exit code (null: not found, killed, timed out) and, when asked for, what it printed. */
export type RunTool = (tool: "gh" | "glab", args: readonly string[], opts: { output: boolean }) => Promise<{ code: number | null; stdout: string }>;

const TIMEOUT_MS = 20_000;
const OUTPUT_MAX = 256 * 1024;
/** How long "signed in" or "not signed in" is taken as still true. */
const LOGIN_TTL_MS = 10 * 60_000;
const TITLE_MAX = 200;

/**
 * Environment variables that choose a host, or hold a token that is sent to
 * whatever host is named: without them a login means one kept for that host.
 * `GH_TOKEN` / `GITHUB_TOKEN` stay: `gh` uses them for GitHub's own hosts only.
 */
const HOST_AND_TOKEN_ENV = ["GH_HOST", "GH_REPO", "GH_DEBUG", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN",
  "GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN", "GITLAB_HOST", "GITLAB_URI", "GL_HOST", "GITLAB_API_HOST", "GLAB_ENABLE_CI_AUTOLOGIN", "CI_JOB_TOKEN"];

export const runTool = (timeoutMs: number): RunTool => (tool, args, { output }) => new Promise((resolve) => {
  const env = childEnv();
  for (const name of HOST_AND_TOKEN_ENV) delete env[name];
  Object.assign(env, { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GLAB_CHECK_UPDATE: "false", GLAB_SEND_TELEMETRY: "false", NO_PROMPT: "1", NO_COLOR: "1" });
  // From the root: both tools read the git repository (and glab a config file) of the folder they run in.
  const child = spawn(tool, args, { cwd: "/", env, stdio: ["ignore", output ? "pipe" : "ignore", "ignore"] });
  // "close" waits for whatever still holds the output, a wrapper script's child too: out of time is the answer by itself.
  const late = setTimeout(() => { child.kill("SIGKILL"); child.stdout?.destroy(); done({ code: null, stdout: "" }); }, timeoutMs);
  late.unref?.();
  const done = (answer: { code: number | null; stdout: string }) => { clearTimeout(late); resolve(answer); };
  const chunks: Buffer[] = [];
  let size = 0;
  child.stdout?.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > OUTPUT_MAX) child.kill("SIGKILL");
    else chunks.push(chunk);
  });
  child.once("error", () => done({ code: null, stdout: "" }));
  child.once("close", (code) => done({ code, stdout: Buffer.concat(chunks).toString("utf8") }));
});

const GITHUB_QUERY = "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){title state isDraft createdAt viewerDidAuthor additions deletions commits(last:1){nodes{commit{statusCheckRollup{state}}}}}}}";
const GITLAB_QUERY = "query($path:ID!,$iid:String!){currentUser{username} project(fullPath:$path){mergeRequest(iid:$iid){title state draft createdAt author{username} diffStatsSummary{additions deletions} headPipeline{status}}}}";

export class PullRequestClient {
  private readonly logins = new Map<string, { until: number; signedIn: Promise<boolean> }>();

  constructor(private readonly run: RunTool = runTool(TIMEOUT_MS), private readonly now: () => number = Date.now) {}

  async status(ref: PullRequestRef): Promise<PullRequestAnswer> {
    if (!await this.signedIn(ref.provider, ref.host)) return { ok: false, reason: "unavailable" };
    const { code, stdout } = ref.provider === "github"
      ? await this.run("gh", ["api", "graphql", "--hostname", ref.host, "-f", `query=${GITHUB_QUERY}`,
        "-f", `owner=${ref.project.split("/")[0]}`, "-f", `repo=${ref.project.split("/")[1]}`, "-F", `number=${ref.number}`], { output: true })
      : await this.run("glab", ["api", "graphql", "--hostname", ref.host, "-f", `query=${GITLAB_QUERY}`,
        "-f", `path=${ref.project}`, "-f", `iid=${ref.number}`], { output: true });
    const status = code === 0 ? (ref.provider === "github" ? githubStatus : gitlabStatus)(parsed(stdout)) : undefined;
    return status ? { ok: true, status } : { ok: false, reason: "failed" };
  }

  /** Whether the provider's tool has a login for this host. Its token is never read here: the output goes nowhere. */
  private signedIn(provider: PullRequestProvider, host: string): Promise<boolean> {
    const key = `${provider} ${host}`;
    const known = this.logins.get(key);
    if (known && known.until > this.now()) return known.signedIn;
    const signedIn = (provider === "github" ? this.run("gh", ["auth", "token", "--hostname", host], { output: false })
      : this.run("glab", ["auth", "status", "--hostname", host], { output: false })).then(({ code }) => code === 0);
    this.logins.set(key, { until: this.now() + LOGIN_TTL_MS, signedIn });
    return signedIn;
  }
}

function parsed(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

type Fields = Record<string, unknown>;
/** Follows `path` through an answer of any shape. */
function at(value: unknown, ...path: Array<string | number>): unknown {
  return path.reduce<unknown>((v, key) => (v && typeof v === "object" ? (v as Fields)[key] : undefined), value);
}
const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

/** Other people's text: one line, without control or text-direction characters, cut to a length. */
function plainTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const line = value.replace(/[\s\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, " ").trim();
  const points = Array.from(line);
  return line ? (points.length > TITLE_MAX ? `${points.slice(0, TITLE_MAX).join("")}…` : line) : undefined;
}

function status(state: PullRequestStatus["state"], ci: PullRequestStatus["ci"], pr: Fields, changes: unknown, mine: boolean): PullRequestStatus {
  const title = plainTitle(pr.title), additions = count(at(changes, "additions")), deletions = count(at(changes, "deletions"));
  const createdAt = typeof pr.createdAt === "string" ? Date.parse(pr.createdAt) : NaN;
  return {
    state,
    ...(ci && (state === "open" || state === "draft") ? { ci } : {}),
    ...(title ? { title } : {}),
    ...(additions !== undefined && deletions !== undefined ? { additions, deletions } : {}),
    ...(Number.isFinite(createdAt) ? { createdAt } : {}),
    ...(mine ? { mine } : {}),
  };
}

const GITHUB_CI: Record<string, PullRequestStatus["ci"]> = { SUCCESS: "passed", PENDING: "running", EXPECTED: "running", FAILURE: "failed", ERROR: "failed" };

/** GitHub's answer as a status, or undefined when it holds no pull request. Exported for tests. */
export function githubStatus(answer: unknown): PullRequestStatus | undefined {
  const pr = at(answer, "data", "repository", "pullRequest") as Fields | undefined;
  const state = pr?.state === "MERGED" ? "merged" : pr?.state === "CLOSED" ? "closed" : pr?.state === "OPEN" ? (pr.isDraft === true ? "draft" : "open") : undefined;
  if (!pr || !state) return undefined;
  return status(state, GITHUB_CI[String(at(pr, "commits", "nodes", 0, "commit", "statusCheckRollup", "state"))], pr, pr, pr.viewerDidAuthor === true);
}

/** A pipeline that was skipped, or waits for somebody to start it, says nothing about the code: no mark. */
const GITLAB_CI: Record<string, PullRequestStatus["ci"]> = {
  SUCCESS: "passed", FAILED: "failed", CANCELED: "failed",
  CREATED: "running", WAITING_FOR_RESOURCE: "running", PREPARING: "running", WAITING_FOR_CALLBACK: "running", PENDING: "running", RUNNING: "running", CANCELING: "running",
};

/** GitLab's answer as a status, or undefined when it holds no merge request. Exported for tests. */
export function gitlabStatus(answer: unknown): PullRequestStatus | undefined {
  const mr = at(answer, "data", "project", "mergeRequest") as Fields | undefined;
  // `locked`: being merged right now.
  const state = mr?.state === "merged" ? "merged" : mr?.state === "closed" ? "closed" : mr?.state === "opened" || mr?.state === "locked" ? (mr.draft === true ? "draft" : "open") : undefined;
  if (!mr || !state) return undefined;
  const me = at(answer, "data", "currentUser", "username");
  return status(state, GITLAB_CI[String(at(mr, "headPipeline", "status")).toUpperCase()], mr, mr.diffStatsSummary, typeof me === "string" && me === at(mr, "author", "username"));
}
