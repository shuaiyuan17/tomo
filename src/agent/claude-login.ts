import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { errorMessage } from "../error-text.js";
import { childEnv, inheritedEnv } from "../child-env.js";
import { CROSS_SESSION_CLI_ARGS } from "./cross-session-guard.js";

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
/**
 * How long `claude auth login` may take to print its sign-in link. It prints
 * it within a second or two; past this the CLI is printing something we do not
 * recognize, and /login says so instead of waiting out the whole flow
 * (2026-12-10: the CLI started shortening the link, the old pattern never
 * matched, and /login sat silent for minutes).
 */
const LOGIN_URL_WAIT_MS = 60 * 1000;
/**
 * The sign-in link, once the CLI has finished printing it (whitespace after
 * it): a link cut at a chunk boundary must not be taken, or a full link would
 * lose its `state` and with it the check of the pasted code.
 */
const LOGIN_URL_RE = /https:\/\/[\w.-]*claude\.(?:com|ai)\/[\w/-]*oauth\/authorize\?[^\s]+(?=\s)/;
/**
 * Newer CLIs print a shortened link (no `state`) unless this is set. The full
 * one keeps the state check in {@link ClaudeLoginManager.complete}.
 */
export const FULL_SIGN_IN_LINK_ENV = "CLAUDE_CODE_FULL_SIGN_IN_LINK";

interface PendingLogin {
  owner: string;
  child: ChildProcessWithoutNullStreams;
  url?: string;
  output: string;
  codeSubmitted: boolean;
  timeout: ReturnType<typeof setTimeout>;
  urlPromise: Promise<string>;
  resolveUrl: (url: string) => void;
  rejectUrl: (err: Error) => void;
  completionPromise: Promise<void>;
  resolveCompletion: () => void;
  rejectCompletion: (err: Error) => void;
}

/** Why /login could not go on: a fixed kind, so the reply can say it in any language. */
export type ClaudeLoginFailure =
  | { kind: "other_owner_in_progress" } | { kind: "expired" }
  | { kind: "submit_failed"; detail: string } | { kind: "start_failed"; detail: string }
  | { kind: "exited"; signal?: string; code?: number | null }
  | { kind: "none_waiting" } | { kind: "other_owner" } | { kind: "verifying" } | { kind: "invalid_code" } | { kind: "state_mismatch" }
  | { kind: "cancelled" } | { kind: "stopped" } | { kind: "verification_failed"; detail?: string };

/** The English text of each (the error's message, as before kinds). */
export function claudeLoginFailureMessage(failure: ClaudeLoginFailure): string {
  switch (failure.kind) {
    case "other_owner_in_progress": return "Another owner already has a Claude login in progress";
    case "expired": return "Claude login expired after 10 minutes; run /login again";
    case "submit_failed": return `Could not submit Claude login code: ${failure.detail}`;
    case "start_failed": return `Could not start Claude login: ${failure.detail}`;
    case "exited": return `Claude login did not complete (${failure.signal ? `signal ${failure.signal}` : `exit code ${failure.code ?? "unknown"}`})`;
    case "none_waiting": return "No Claude login is waiting; send /login first";
    case "other_owner": return "This Claude login belongs to another owner";
    case "verifying": return "That Claude login code is already being verified";
    case "invalid_code": return "Invalid authorization code; paste the complete code returned by Claude";
    case "state_mismatch": return "Authorization code does not match the active /login request";
    case "cancelled": return "Claude login cancelled";
    case "stopped": return "Tomo stopped during Claude login";
    case "verification_failed": return `Claude login verification failed${failure.detail ? `: ${failure.detail}` : ""}`;
  }
}

/** A /login failure of ours; `detail` fields carry the CLI's or the OS's own words. */
export class ClaudeLoginError extends Error {
  timedOut?: boolean;
  constructor(readonly failure: ClaudeLoginFailure) {
    super(claudeLoginFailureMessage(failure));
    this.name = "ClaudeLoginError";
  }
}

export interface ClaudeLoginManagerOptions {
  spawnLogin?: () => ChildProcessWithoutNullStreams;
  verifyLogin?: () => Promise<void>;
  timeoutMs?: number;
  /** How long to wait for the sign-in link (default {@link LOGIN_URL_WAIT_MS}). */
  urlWaitMs?: number;
}

export interface ClaudeLoginStart {
  url: string;
  reused: boolean;
}

export interface ClaudeLoginCompletion {
  verified: boolean;
  verificationError?: string;
  /** The verification error itself, for a reply in the owner's language (src/i18n/error-detail.ts). */
  verificationFailure?: unknown;
}

/**
 * Owns the single machine-global Claude OAuth flow. The PKCE verifier lives in
 * the waiting `claude auth login` child, so the process must stay alive between
 * sending the URL and receiving the one-time code from the owner.
 */
export class ClaudeLoginManager {
  private pending: PendingLogin | null = null;
  private readonly spawnLogin: () => ChildProcessWithoutNullStreams;
  private readonly verifyLogin: () => Promise<void>;
  private readonly timeoutMs: number;
  private readonly urlWaitMs: number;

  constructor(options: ClaudeLoginManagerOptions = {}) {
    this.spawnLogin = options.spawnLogin ?? (() => spawn(resolveClaudeExecutable(), ["auth", "login"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: claudeLoginEnv(),
    }));
    this.verifyLogin = options.verifyLogin ?? verifyClaudeLogin;
    this.timeoutMs = options.timeoutMs ?? LOGIN_TIMEOUT_MS;
    this.urlWaitMs = options.urlWaitMs ?? LOGIN_URL_WAIT_MS;
  }

  async start(owner: string): Promise<ClaudeLoginStart> {
    const normalizedOwner = owner.toLowerCase();
    if (this.pending) {
      if (this.pending.owner !== normalizedOwner) {
        throw new ClaudeLoginError({ kind: "other_owner_in_progress" });
      }
      return {
        url: this.pending.url ?? await this.pending.urlPromise,
        reused: true,
      };
    }

    const child = this.spawnLogin();
    let resolveUrl!: (url: string) => void;
    let rejectUrl!: (err: Error) => void;
    const urlPromise = new Promise<string>((resolve, reject) => {
      resolveUrl = resolve;
      rejectUrl = reject;
    });
    let resolveCompletion!: () => void;
    let rejectCompletion!: (err: Error) => void;
    const completionPromise = new Promise<void>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });
    // A child can fail before `/login <code>` attaches its await. Keep that
    // rejection observed while preserving it for the eventual caller.
    void completionPromise.catch(() => {});

    const pending: PendingLogin = {
      owner: normalizedOwner,
      child,
      output: "",
      codeSubmitted: false,
      timeout: setTimeout(() => {
        const err = new ClaudeLoginError({ kind: "expired" });
        rejectUrl(err);
        rejectCompletion(err);
        child.kill();
        this.clearPending(pending);
      }, this.timeoutMs),
      urlPromise,
      resolveUrl,
      rejectUrl,
      completionPromise,
      resolveCompletion,
      rejectCompletion,
    };
    this.pending = pending;

    const capture = (chunk: Buffer | string): void => {
      pending.output = (pending.output + chunk.toString()).slice(-16_000);
      if (pending.url) return;
      const match = LOGIN_URL_RE.exec(pending.output);
      if (match) {
        pending.url = match[0];
        pending.resolveUrl(match[0]);
      }
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    child.stdin.on("error", (err) => {
      pending.rejectCompletion(new ClaudeLoginError({ kind: "submit_failed", detail: err.message }));
    });

    child.once("error", (err) => {
      pending.rejectUrl(new ClaudeLoginError({ kind: "start_failed", detail: err.message }));
      pending.rejectCompletion(err);
      this.clearPending(pending);
    });
    child.once("exit", (code, signal) => {
      // Exit 0 after a submitted code means the CLI accepted the exchange. The
      // separate authenticated probe below is the authoritative verification.
      if (code === 0 && pending.codeSubmitted) {
        pending.resolveCompletion();
      } else {
        const err = new ClaudeLoginError({ kind: "exited", ...(signal ? { signal } : { code }) });
        pending.rejectUrl(err);
        pending.rejectCompletion(err);
      }
      this.clearPending(pending);
    });

    // No link in time: the CLI printed something we do not recognize. Fail
    // now, with what it did print, rather than wait out the whole flow.
    const urlTimer = setTimeout(() => {
      if (pending.url || this.pending !== pending) return;
      const said = pending.output.replace(/\s+/g, " ").trim().slice(-200);
      const err = new ClaudeLoginError({
        kind: "start_failed",
        detail: `no sign-in link from \`claude auth login\` after ${Math.round(this.urlWaitMs / 1000)}s${said ? ` (it said: ${said})` : ""}`,
      });
      pending.rejectUrl(err);
      pending.rejectCompletion(err);
      child.kill();
      this.clearPending(pending);
    }, this.urlWaitMs);
    try {
      return { url: await urlPromise, reused: false };
    } finally {
      clearTimeout(urlTimer);
    }
  }

  async complete(owner: string, code: string): Promise<ClaudeLoginCompletion> {
    const pending = this.pending;
    if (!pending) throw new ClaudeLoginError({ kind: "none_waiting" });
    if (pending.owner !== owner.toLowerCase()) {
      throw new ClaudeLoginError({ kind: "other_owner" });
    }
    if (pending.codeSubmitted) throw new ClaudeLoginError({ kind: "verifying" });

    const trimmed = code.trim();
    const hash = trimmed.lastIndexOf("#");
    if (hash <= 0 || hash === trimmed.length - 1 || /\s/.test(trimmed)) {
      throw new ClaudeLoginError({ kind: "invalid_code" });
    }
    // The full link carries the state to check the code against. A shortened
    // link (a CLI that ignored FULL_SIGN_IN_LINK_ENV) does not; the CLI still
    // checks the code against its own PKCE verifier, so it is let through.
    const link = pending.url ? parseUrl(pending.url) : null;
    if (!link) throw new ClaudeLoginError({ kind: "state_mismatch" });
    const expectedState = link.searchParams.get("state");
    const receivedState = trimmed.slice(hash + 1);
    if (expectedState !== null && receivedState !== expectedState) {
      throw new ClaudeLoginError({ kind: "state_mismatch" });
    }

    pending.codeSubmitted = true;
    pending.child.stdin.end(`${trimmed}\n`);
    await pending.completionPromise;
    try {
      await this.verifyLogin();
      return { verified: true };
    } catch (err) {
      return {
        verified: false,
        verificationError: errorMessage(err),
        verificationFailure: err,
      };
    }
  }

  cancel(owner: string): boolean {
    const pending = this.pending;
    if (!pending || pending.owner !== owner.toLowerCase()) return false;
    const err = new ClaudeLoginError({ kind: "cancelled" });
    pending.rejectUrl(err);
    pending.rejectCompletion(err);
    pending.child.kill();
    this.clearPending(pending);
    return true;
  }

  stop(): void {
    const pending = this.pending;
    if (!pending) return;
    const err = new ClaudeLoginError({ kind: "stopped" });
    pending.rejectUrl(err);
    pending.rejectCompletion(err);
    pending.child.kill();
    this.clearPending(pending);
  }

  private clearPending(pending: PendingLogin): void {
    clearTimeout(pending.timeout);
    if (this.pending === pending) this.pending = null;
  }
}

function parseUrl(text: string): URL | null {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

/**
 * The environment for `claude auth login` behind /login: ours, asking for the
 * full sign-in link, and for no browser window. The owner asked from a chat
 * and opens the link there; nobody may be at this machine. The CLI has no
 * switch for that, but it opens the page with the program BROWSER names, and
 * `true` does nothing. It prints the link either way. (`tomo login`, in a
 * terminal, runs the CLI itself and still opens the browser.)
 */
export function claudeLoginEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...childEnv(env), [FULL_SIGN_IN_LINK_ENV]: "1", BROWSER: "true" };
}

/** The verification call's arguments; exported for tests. */
export const CLAUDE_VERIFY_ARGS = ["-p", "Reply with exactly OK.", "--safe-mode", "--no-session-persistence", "--tools", "", ...CROSS_SESSION_CLI_ARGS] as const;

export function verifyClaudeLogin(): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      resolveClaudeExecutable(),
      [...CLAUDE_VERIFY_ARGS],
      { timeout: 60_000, env: inheritedEnv() },
      (err, stdout, stderr) => {
        if (!err) {
          resolve();
          return;
        }
        const detail = `${stderr || stdout}`.trim().split("\n")[0]?.slice(0, 300);
        const failure = new ClaudeLoginError({ kind: "verification_failed", ...(detail ? { detail } : {}) });
        // execFile's timeout kills the child: say so, so callers can tell a
        // slow/unreachable service from a missing login.
        if ((err as { killed?: boolean }).killed) failure.timedOut = true;
        reject(failure);
      },
    );
  });
}

/**
 * The Claude Code binary to run `auth login` and the verification prompt with.
 *
 * Not a bare "claude" from PATH: under launchd PATH is minimal, so the
 * user's ~/.local/bin install is invisible and the login fails with
 * `spawn claude ENOENT` — at exactly the moment every model turn is failing
 * on an expired token and /login is the only way back. The Agent SDK already
 * ships the platform binary it runs the sessions with, so logging in through
 * that same binary also writes the credentials the sessions will read.
 *
 * Order: an explicit TOMO_CLAUDE_PATH, the SDK's bundled platform binary,
 * then "claude" from PATH as before.
 */
export function resolveClaudeExecutable(
  env: NodeJS.ProcessEnv = process.env,
  resolvePackage: (id: string) => string = (id) => createRequire(import.meta.url).resolve(id),
  exists: (path: string) => boolean = existsSync,
  platform: string = process.platform,
  arch: string = process.arch,
  isMusl: () => boolean = detectMusl,
): string {
  const explicit = env.TOMO_CLAUDE_PATH?.trim();
  if (explicit) return explicit;
  for (const name of bundledPackageNames(platform, arch, isMusl)) {
    try {
      const pkg = resolvePackage(`@anthropic-ai/${name}/package.json`);
      const binary = join(dirname(pkg), platform === "win32" ? "claude.exe" : "claude");
      if (exists(binary)) return binary;
    } catch {
      // Package not installed for this platform: try the next candidate.
    }
  }
  return "claude";
}

/**
 * The SDK's platform packages in the order the SDK itself tries them
 * (mirrors its resolver, Android included): on
 * Linux npm installs both the glibc and the musl build, and the glibc binary
 * will not even start on a musl system, so musl goes first there.
 */
export function bundledPackageNames(platform: string, arch: string, isMusl: () => boolean): string[] {
  if (platform === "android") return [`claude-agent-sdk-linux-${arch}-android`];
  const base = `claude-agent-sdk-${platform}-${arch}`;
  if (platform !== "linux") return [base];
  return isMusl() ? [`${base}-musl`, base] : [base, `${base}-musl`];
}

function detectMusl(): boolean {
  const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined;
  return !report?.header?.glibcVersionRuntime;
}
