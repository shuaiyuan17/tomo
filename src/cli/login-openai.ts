import { Command } from "commander";
import type { LoginHost, LoginIo, OpenaiLoginResult, SignInStoreError, StoredOpenaiSignIn } from "../runtime/opencode/index.js";
import type { OpencodeRuntimeStatus } from "../runtime/opencode/install.js";

/**
 * `tomo login openai`: sign the OpenCode runtime in to ChatGPT, from a
 * terminal. The sign-in is kept by OpenCode in Tomo's own data folder
 * (`data/opencode/state`), where the daemon's host reads it when it starts.
 *
 * It is a separate process from the daemon, and the sign-in must have one
 * holder (its refresh token rotates, and the database is one folder). So a
 * sign-in or a sign-out runs only with Tomo stopped, runtime on or off: it
 * takes Tomo's maintenance lock (`tomo.lock`, which a running Tomo holds for
 * its whole life and `tomo backup restore` takes) and keeps it until the host
 * is closed. No Tomo can
 * start under it and no restore can swap `data/` away from the open database;
 * OpenCode's own lock (`opencode.lock`) keeps a second sign-in and `tomo
 * runtime install | remove` out.
 *
 * `--status` changes nothing and starts no host: it reads the database
 * read-only (`readStoredOpenaiSignIns`), with no lock and no pid check, so it
 * works while Tomo runs.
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

/**
 * `--status`: what is stored, read-only. A stored sign-in can have been
 * revoked or have expired since; only the host, when Tomo uses it, finds out,
 * and this says so rather than call it valid.
 */
function showStatus(deps: LoginOpenaiDeps): number {
  let signIns: StoredOpenaiSignIn[];
  try {
    signIns = deps.storedSignIns();
  } catch (err) {
    // Not "not signed in": what is there could not be read.
    // Told apart by name, not `instanceof`: the class is in the runtime module, which this file loads only when it runs.
    deps.err(isSignInStoreError(err)
      ? `Cannot read the ChatGPT sign-in from ${err.path}: ${deps.scrub(err.detail)}`
      : `Cannot read the ChatGPT sign-in: ${deps.scrub(err instanceof Error ? err.message : String(err))}`);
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
  // Maintenance lock first, state lock last, neither waited for: the order every holder uses.
  const SIGN_IN_OPEN = "Another process has the OpenCode sign-in open (another `tomo login openai`, a `tomo runtime` command, or `tomo backup restore`). Let it finish and run this again.";
  let maintenance: { release: () => void } | null = null;
  let lock: { release: () => void } | null = null;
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
    refusal = `ChatGPT sign-in could not run: ${deps.scrub(err instanceof Error ? err.message : String(err))}`;
  }
  if (refusal !== null || !maintenance || !lock) {
    lock?.release();
    maintenance?.release();
    deps.err(refusal ?? "ChatGPT sign-in could not run.");
    return 1;
  }
  // Ctrl-C while `--logout` waits for the host: the wait ends there. (A sign-in handles it itself, to cancel its attempt.)
  const interruptible: Pick<LoginIo, "sleep" | "now"> = {
    now: io.now,
    sleep: (ms) => new Promise<void>((resolve, reject) => {
      const stop = () => reject(new Error("interrupted"));
      if (io.signal?.aborted) return stop();
      io.signal?.addEventListener("abort", stop, { once: true });
      void io.sleep(ms).then(() => { io.signal?.removeEventListener("abort", stop); resolve(); }, reject);
    }),
  };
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

    const result = await deps.login(host, directory, { device: deps.device }, io);
    switch (result.outcome) {
      case "complete": {
        const who = result.signIns.find((s) => !s.needsAuth);
        // "Complete" with nothing stored, or only a sign-in that is already refused, is not a sign-in.
        if (!who) {
          deps.err("ChatGPT sign-in failed: OpenCode said it was complete, but it holds no valid sign-in.");
          deps.err("Run `tomo login openai` to try again.");
          return 1;
        }
        io.out(`Signed in to ChatGPT${who.identity ? ` as ${who.identity}` : ""}.`);
        io.out("Start Tomo with `tomo start`.");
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
  } catch (err) {
    if (deps.mode !== "login" && io.signal?.aborted) {
      deps.err("Cancelled.");
      return 130;
    }
    deps.err(`ChatGPT sign-in could not run: ${deps.scrub(err instanceof Error ? err.message : String(err))}`);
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
    const { spawn } = await import("node:child_process");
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
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => Date.now(),
        signal: abort.signal,
        openUrl: (url) => {
          // Only for a person at a terminal on a Mac; everyone else has the printed link.
          if (process.platform !== "darwin" || process.stdout.isTTY !== true) return;
          spawn("open", [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
        },
      },
      err: (line) => console.error(line),
    }));
  });
