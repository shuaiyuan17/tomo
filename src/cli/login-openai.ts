import { spawn } from "node:child_process";
import { Command } from "commander";
import type { LoginHost, LoginIo, OpenaiLoginResult, SignInStoreError, StoredOpenaiSignIn } from "../runtime/opencode/index.js";
import type { OpencodeRuntimeStatus } from "../runtime/opencode/install.js";
import { errorMessage } from "../error-text.js";
import { sleep } from "../sleep.js";

/**
 * `tomo login openai`: signs the OpenCode runtime in to ChatGPT; the sign-in
 * lives in `data/opencode/state`. It must have one holder (its refresh token
 * rotates), so sign-in and sign-out run only with Tomo stopped: the
 * maintenance lock is held until the host closes, which keeps Tomo and
 * restores out, and OpenCode's own lock keeps out another sign-in and
 * `tomo runtime install | remove`. `--status` reads read-only, with no lock,
 * so it works while Tomo runs.
 */
export interface LoginOpenaiDeps {
  mode: "login" | "status" | "logout";
  device: boolean;
  runtimeStatus: () => OpencodeRuntimeStatus;
  runningPid: () => number | null;
  /** Take Tomo's maintenance lock (`tomo.lock`); null when a running Tomo, or a maintenance command, holds it. */
  maintenanceLock: () => { release: () => void } | null;
  /** Take OpenCode's lock (`opencode.lock`, install.ts); null when another process holds it. */
  lock: () => { release: () => void } | null;
  openHost: () => Promise<{ host: LoginHost; directory: string }>;
  login: (host: LoginHost, directory: string, options: { device: boolean }, io: LoginIo) => Promise<OpenaiLoginResult>;
  /** The stored ChatGPT sign-ins, read without a host or a lock (`readStoredOpenaiSignIns`). For `--status`. */
  storedSignIns: () => StoredOpenaiSignIn[];
  logout: (host: LoginHost, directory: string, io: Pick<LoginIo, "sleep" | "now">) => Promise<number>;
  /** Cut anything shaped like a credential out of text that came from the host. */
  scrub: (text: string) => string;
  io: LoginIo;
  err: (line: string) => void;
}

function isSignInStoreError(err: unknown): err is SignInStoreError {
  return err instanceof Error && err.name === "SignInStoreError" && typeof (err as SignInStoreError).path === "string" && typeof (err as SignInStoreError).detail === "string";
}

/** A stored sign-in may since be revoked; only the host finds out, and this says so. */
function showStatus(deps: LoginOpenaiDeps): number {
  let signIns: StoredOpenaiSignIn[];
  try {
    signIns = deps.storedSignIns();
  } catch (err) {
    // Not "not signed in": what is there could not be read.
    // Told apart by name, not `instanceof`: the class is in the runtime module, which this file loads only when it runs.
    deps.err(isSignInStoreError(err)
      ? `Cannot read the ChatGPT sign-in from ${err.path}: ${deps.scrub(err.detail)}`
      : `Cannot read the ChatGPT sign-in: ${deps.scrub(errorMessage(err))}`);
    return 1;
  }
  if (signIns.length === 0) {
    deps.io.out("Not signed in to ChatGPT. Run `tomo login openai`.");
    return 1;
  }
  for (const signIn of signIns) deps.io.out(signIn.label ? `Signed in to ChatGPT (${deps.scrub(signIn.label)}).` : "Signed in to ChatGPT.");
  deps.io.out("Whether it still works is known only when Tomo uses it: a stored sign-in can have been revoked since.");
  return 0;
}

type Held = { release: () => void };
interface SignInLocks { maintenance: Held; lock: Held }

const SIGN_IN_OPEN = "Another process has the OpenCode sign-in open (another `tomo login openai`, a `tomo runtime` command, or `tomo backup restore`). Let it finish and run this again.";

/**
 * Maintenance lock first, state lock last, neither waited for: the order every
 * holder uses. The refusal when either is held or cannot be taken, with the
 * one taken let go.
 */
export function takeSignInLocks(deps: Pick<LoginOpenaiDeps, "maintenanceLock" | "lock" | "scrub">, name = "ChatGPT"): SignInLocks | { refusal: string } {
  let maintenance: Held | null = null;
  let lock: Held | null = null;
  let refusal: string | null = null;
  try {
    maintenance = deps.maintenanceLock();
    lock = deps.lock();
    if (!maintenance) {
      // Another sign-in holds both; anything else that holds the first one leaves the second free.
      refusal = lock ? "Tomo is running or starting, or a maintenance command (`tomo backup restore`, `tomo db repair`) is. Run `tomo stop` (or let the command finish), run this command again, then `tomo start`." : SIGN_IN_OPEN;
    } else if (!lock) {
      refusal = SIGN_IN_OPEN;
    }
  } catch (err) {
    refusal = `${name} sign-in could not run: ${deps.scrub(errorMessage(err))}`;
  }
  if (refusal !== null || !maintenance || !lock) {
    lock?.release();
    maintenance?.release();
    return { refusal: refusal ?? "ChatGPT sign-in could not run." };
  }
  return { maintenance, lock };
}

/** Ctrl-C while `--logout` waits for the host: the wait ends there. (A sign-in handles it itself, to cancel its attempt.) */
function interruptibleWait(io: LoginIo): Pick<LoginIo, "sleep" | "now"> {
  return {
    now: io.now,
    sleep: (ms) => new Promise<void>((resolve, reject) => {
      const stop = () => reject(new Error("interrupted"));
      if (io.signal?.aborted) return stop();
      io.signal?.addEventListener("abort", stop, { once: true });
      void io.sleep(ms).then(() => { io.signal?.removeEventListener("abort", stop); resolve(); }, reject);
    }),
  };
}

/** Only for a person at a terminal on a Mac; everyone else has the printed link. */
export function openInBrowser(url: string): void {
  if (process.platform !== "darwin" || process.stdout.isTTY !== true) return;
  spawn("open", [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

/** What a sign-in attempt ended in, said; the exit code. */
function reportSignIn(deps: LoginOpenaiDeps, result: OpenaiLoginResult): number {
  switch (result.outcome) {
    case "complete": {
      const who = result.signIns.find((s) => !s.needsAuth);
      // "Complete" with nothing stored, or only a sign-in that is already refused, is not a sign-in.
      if (!who) {
        deps.err("ChatGPT sign-in failed: OpenCode said it was complete, but it holds no valid sign-in.");
        deps.err("Run `tomo login openai` to try again.");
        return 1;
      }
      deps.io.out(`Signed in to ChatGPT${who.identity ? ` as ${who.identity}` : ""}.`);
      deps.io.out("Start Tomo with `tomo start`.");
      return 0;
    }
    case "failed":
      deps.err(`ChatGPT sign-in failed: ${result.message}`);
      deps.err("Run `tomo login openai` to try again.");
      return 1;
    case "expired":
      deps.err("The sign-in was not finished in time. Run `tomo login openai` to try again.");
      return 1;
    case "cancelled":
      break;
  }
  deps.err("Sign-in cancelled.");
  return 130;
}

export async function runLoginOpenai(deps: LoginOpenaiDeps): Promise<number> {
  const { io } = deps;
  const runtime = deps.runtimeStatus();
  if (runtime.state !== "installed") {
    deps.err(runtime.state === "missing"
      ? "The OpenCode runtime is not installed. Run `tomo runtime install opencode` first."
      : "The OpenCode runtime's install is not usable. Run `tomo runtime install opencode` first (`tomo runtime status` says what is wrong).");
    return 1;
  }
  if (deps.mode === "status") return showStatus(deps);
  const pid = deps.runningPid();
  if (pid !== null) {
    deps.err(`Tomo is running (PID ${pid}). Signing in to or out of ChatGPT needs Tomo stopped: run \`tomo stop\`, run this command again, then \`tomo start\`. (\`tomo login openai --status\` works while Tomo runs.)`);
    return 1;
  }
  // The pid file is a courtesy for the message above; the locks are what hold.
  const taken = takeSignInLocks(deps);
  if ("refusal" in taken) {
    deps.err(taken.refusal);
    return 1;
  }
  const { maintenance, lock } = taken;
  const interruptible = interruptibleWait(io);
  let host: LoginHost | undefined;
  try {
    const opened = await deps.openHost();
    host = opened.host;
    const { directory } = opened;

    if (deps.mode === "logout") {
      const removed = await deps.logout(host, directory, interruptible);
      io.out(removed === 0 ? "Not signed in to ChatGPT: nothing to sign out of." : "Signed out of ChatGPT.");
      return 0;
    }

    return reportSignIn(deps, await deps.login(host, directory, { device: deps.device }, io));
  } catch (err) {
    if (deps.mode !== "login" && io.signal?.aborted) {
      deps.err("Cancelled.");
      return 130;
    }
    deps.err(`ChatGPT sign-in could not run: ${deps.scrub(errorMessage(err))}`);
    return 1;
  } finally {
    await host?.close().catch(() => {});
    lock.release();
    maintenance.release();
  }
}

export const loginOpenaiCommand = new Command("openai")
  .description("Sign the OpenCode runtime in to ChatGPT (opens a browser; --device for a link and a code)")
  .option("--device", "Sign in with a link and a code, for a machine with no browser", false)
  .option("--status", "Say whether a ChatGPT sign-in is stored (read-only; works while Tomo runs)", false)
  .option("--logout", "Sign out of ChatGPT and delete the stored sign-in", false)
  .action(async (opts: { device?: boolean; status?: boolean; logout?: boolean }) => {
    if (opts.status && opts.logout) {
      console.error("Give --status or --logout, not both.");
      process.exit(1);
    }
    const { defaultRuntimePaths } = await import("../runtime-paths.js");
    const { getRunningPid } = await import("./status-info.js");
    const install = await import("../runtime/opencode/install.js");
    const opencode = await import("../runtime/opencode/index.js");
    const { acquireMaintenanceLock, maintenanceLockPath } = await import("../db/lock.js");
    const { tomoHome } = defaultRuntimePaths;
    const stateDir = install.opencodeStateDir(tomoHome);
    const abort = new AbortController();
    process.once("SIGINT", () => abort.abort());
    process.exit(await runLoginOpenai({
      mode: opts.status ? "status" : opts.logout ? "logout" : "login",
      device: Boolean(opts.device),
      runtimeStatus: () => install.opencodeRuntimeStatus(tomoHome),
      runningPid: () => getRunningPid(),
      maintenanceLock: () => acquireMaintenanceLock(maintenanceLockPath(tomoHome)),
      lock: () => install.acquireOpencodeLock(tomoHome),
      openHost: () => opencode.openLoginHost({ runtimeDir: install.opencodeRuntimeDir(tomoHome), dataDir: install.opencodeDataDir(tomoHome), stateDir }),
      login: opencode.runOpenaiLogin,
      storedSignIns: () => opencode.readStoredOpenaiSignIns(stateDir),
      logout: opencode.openaiLogout,
      scrub: opencode.withoutSecrets,
      io: {
        out: (line) => console.log(line),
        sleep,
        now: () => Date.now(),
        signal: abort.signal,
        openUrl: openInBrowser,
      },
      err: (line) => console.error(line),
    }));
  });
