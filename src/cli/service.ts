import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { defaultRuntimePaths } from "../runtime-paths.js";
import { DAEMON_STOP_TIMEOUT_MS, isPidAlive, isRecordedProcessLive, readPidFileRecord, stopRecordedDaemon } from "./pidfile.js";
import { sleep } from "../sleep.js";
import { readStartupReport, startupReportPath } from "../startup-report.js";
import { isEnoent } from "../fs-utils.js";

const execFileAsync = promisify(execFile);

const LAUNCH_AGENT_LABEL = "ai.tomo";
/** The PATH the LaunchAgent gives Tomo: not the shell's, so a program found from a terminal may be missing here. */
export const LAUNCH_AGENT_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

export const LAUNCH_AGENT_PLIST_PATH = join(
  homedir(),
  "Library",
  "LaunchAgents",
  `${LAUNCH_AGENT_LABEL}.plist`,
);

const PID_FILE = defaultRuntimePaths.pidFile;

export function isMacOS(): boolean {
  return process.platform === "darwin";
}

export function isAutostartEnabled(): boolean {
  return isMacOS() && existsSync(LAUNCH_AGENT_PLIST_PATH);
}

export async function enableAutostart(): Promise<void> {
  if (!isMacOS()) {
    throw new Error("Autostart is only supported on macOS.");
  }

  // Everything that can fail on the filesystem happens before the daemon is
  // stopped, so a failed preflight leaves Tomo running.
  const plist = buildPlist();
  // launchd opens the log files before the daemon runs; their directory must exist.
  mkdirSync(join(homedir(), ".tomo", "logs"), { recursive: true });
  mkdirSync(dirname(LAUNCH_AGENT_PLIST_PATH), { recursive: true });
  // A reinstall replaces a working agent: keep it, so a failed bootstrap
  // puts it back instead of leaving the owner with no autostart at all.
  // Kept as bytes: the installed copy may be a binary plist.
  let previous: Buffer | null = null;
  try {
    previous = readFileSync(LAUNCH_AGENT_PLIST_PATH);
  } catch (err) {
    if (!isEnoent(err)) {
      throw new Error(`Cannot back up the installed LaunchAgent before replacing it: ${(err as Error).message}`, { cause: err });
    }
  }
  // Wait for a manually started daemon to exit before handing the pid file to
  // launchd: bootstrapping during its graceful shutdown would start a second
  // daemon beside it. If it will not die, refuse (stopRecordedDaemon throws).
  await stopRecordedDaemon(PID_FILE);

  writePlistAtomically(LAUNCH_AGENT_PLIST_PATH, plist);

  const domain = guiDomain();

  // Idempotent: if a previous job is still loaded, bootout first so bootstrap succeeds.
  await runLaunchctl(["bootout", `${domain}/${LAUNCH_AGENT_LABEL}`], { ignoreFailure: true });
  try {
    await runLaunchctl(["bootstrap", domain, LAUNCH_AGENT_PLIST_PATH]);
  } catch (err) {
    if (previous !== null) {
      // Put the agent that was working back, loaded, rather than none.
      try {
        writePlistAtomically(LAUNCH_AGENT_PLIST_PATH, previous);
        await runLaunchctl(["bootstrap", domain, LAUNCH_AGENT_PLIST_PATH], { ignoreFailure: true });
      } catch { /* the original error is the one worth reporting */ }
      throw err;
    }
    // Roll back the plist so isAutostartEnabled() doesn't report a half-installed state.
    try { unlinkSync(LAUNCH_AGENT_PLIST_PATH); } catch { /* ignore */ }
    throw err;
  }
}

/** Write-then-rename, so a failed write (a full disk) never leaves a
 *  truncated plist where a working one was. */
function writePlistAtomically(path: string, content: string | Buffer): void {
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, content);
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* never created */ }
    throw err;
  }
}

export async function disableAutostart(): Promise<void> {
  if (!isMacOS()) {
    throw new Error("Autostart is only supported on macOS.");
  }

  const domain = guiDomain();
  await runLaunchctl(["bootout", `${domain}/${LAUNCH_AGENT_LABEL}`], { ignoreFailure: true });

  if (existsSync(LAUNCH_AGENT_PLIST_PATH)) {
    unlinkSync(LAUNCH_AGENT_PLIST_PATH);
  }
}

export async function restartAutostart(): Promise<void> {
  if (!isMacOS()) {
    throw new Error("Autostart is only supported on macOS.");
  }
  if (!existsSync(LAUNCH_AGENT_PLIST_PATH)) {
    throw new Error(
      "Autostart is not enabled. Run `tomo config` → Autostart to enable it, or `tomo start` to run manually.",
    );
  }
  const domain = guiDomain();
  const askedAt = Date.now();
  // The record's pid is what a new pid file must differ from; the pid we
  // signal and wait on must still be the recorded daemon. A recycled pid is
  // alive but not ours: SIGTERM would kill a stranger, and the wait would time
  // out.
  const oldRecord = readPidFileRecord(PID_FILE);
  const recordedPid = oldRecord?.pid ?? null;
  const oldPid = oldRecord !== null && isRecordedProcessLive(oldRecord) ? oldRecord.pid : null;

  // A loaded job is restarted in place by kickstart. When the plist is on disk
  // but the job is not loaded (after `tomo stop`, which boots it out),
  // kickstart fails: bootstrap it from the plist instead.
  try {
    await runLaunchctl(["kickstart", "-k", `${domain}/${LAUNCH_AGENT_LABEL}`]);
  } catch {
    await runLaunchctl(["bootstrap", domain, LAUNCH_AGENT_PLIST_PATH]);
  }

  // A tomo launchd did not start (`tomo start` by hand) is out of
  // kickstart's reach: SIGTERM it so launchd can take over. Identity is
  // re-confirmed after the launchctl await, since kickstart may have reaped
  // the old daemon and its pid been recycled meanwhile.
  if (oldPid !== null && oldRecord !== null && isRecordedProcessLive(oldRecord)) {
    try { process.kill(oldPid, "SIGTERM"); } catch { /* already dead */ }
  }

  // kickstart returns once SIGTERM is sent: wait for the old process to exit
  // and a new one to come up (see DAEMON_STOP_TIMEOUT_MS).
  const timeoutSec = Math.round(DAEMON_STOP_TIMEOUT_MS / 1000);
  const deadline = Date.now() + DAEMON_STOP_TIMEOUT_MS;
  let waitingOn = oldPid;
  for (let tick = 1; Date.now() < deadline; tick++) {
    await sleep(300);
    if (waitingOn !== null && isPidAlive(waitingOn)) {
      // The poll is cheap liveness; every tenth tick (~3s) `ps` confirms it is
      // still our daemon, so a recycled pid cannot hold the wait for the whole
      // budget.
      if (tick % 10 !== 0 || (oldRecord !== null && isRecordedProcessLive(oldRecord))) continue;
      waitingOn = null;
    }
    const newPid = readPidFile();
    if (newPid !== null && newPid !== recordedPid) return;
    // The new one already failed (a setup problem ends a start within a
    // second, before a poll sees its pid): no point waiting out the budget.
    if (waitingOn === null || !isPidAlive(waitingOn)) {
      const report = readStartupReport(startupReportPath(defaultRuntimePaths.tomoHome));
      // Strictly after the request: an older failed report is the one being fixed.
      if (report && report.startedAt >= askedAt && (report.state === "failed" || report.state === "crashed")) {
        throw new Error("Tomo started but did not come up.");
      }
    }
  }
  throw new Error(
    `Restart didn't complete within ${timeoutSec}s (old PID ${oldPid ?? "?"} still alive or no new PID file yet). Check \`tomo status\` and logs.`,
  );
}

function readPidFile(): number | null {
  return readPidFileRecord(PID_FILE)?.pid ?? null;
}

/**
 * Unload the running LaunchAgent job without removing the plist: the job
 * comes back at next login. disableAutostart() removes it for good.
 */
export async function stopLaunchdJob(): Promise<void> {
  if (!isMacOS()) {
    throw new Error("Autostart is only supported on macOS.");
  }
  const domain = guiDomain();
  await runLaunchctl(["bootout", `${domain}/${LAUNCH_AGENT_LABEL}`], { ignoreFailure: true });
}

function guiDomain(): string {
  return `gui/${process.getuid?.() ?? 501}`;
}

async function runLaunchctl(
  args: string[],
  opts: { ignoreFailure?: boolean } = {},
): Promise<void> {
  try {
    await execFileAsync("launchctl", args);
  } catch (err) {
    if (opts.ignoreFailure) return;
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const detail = (e.stderr || e.stdout || e.message || "").toString().trim();
    throw new Error(`launchctl ${args.join(" ")} failed: ${detail}`, { cause: err });
  }
}

/** launchd's post-SIGTERM grace period, in whole seconds: the same bound
 *  `tomo stop` gives the daemon. */
export const LAUNCH_AGENT_EXIT_TIMEOUT_SEC = Math.ceil(DAEMON_STOP_TIMEOUT_MS / 1000);

/**
 * How long the daemon's shutdown may run before it exits without finishing
 * (shutdownOnSignal in cli/start.ts): inside launchd's grace period, so the
 * overrun is recorded and the pid file released before launchd's SIGKILL,
 * which would do neither.
 */
export const SHUTDOWN_DEADLINE_MS = DAEMON_STOP_TIMEOUT_MS - 10_000;

export interface PlistInputs {
  /** The node binary launchd runs. Default: a stable alias of `process.execPath`. */
  nodePath?: string;
  /** The tomo CLI script. Default: the real path of `process.argv[1]`. */
  cliPath?: string;
  /** Home directory. Default: `os.homedir()`. */
  home?: string;
}

export function buildPlist(inputs: PlistInputs = {}): string {
  const homeDir = inputs.home ?? homedir();
  const nodePath = escapeXml(inputs.nodePath ?? stableNodePath(process.execPath));
  const cliPath = escapeXml(inputs.cliPath ?? resolveCliPath());
  const home = escapeXml(homeDir);
  const logDir = join(homeDir, ".tomo", "logs");
  const tomoLogPath = escapeXml(join(logDir, "tomo.log"));
  const stdoutPath = escapeXml(join(logDir, "launchd.out.log"));
  const stderrPath = escapeXml(join(logDir, "launchd.err.log"));
  const EXIT_TIMEOUT_SEC = LAUNCH_AGENT_EXIT_TIMEOUT_SEC;
  const SHUTDOWN_DEADLINE_SEC = SHUTDOWN_DEADLINE_MS / 1000;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LAUNCH_AGENT_LABEL}</string>

    <key>ProgramArguments</key>
    <array>
        <string>${nodePath}</string>
        <string>${cliPath}</string>
        <string>start</string>
        <string>--foreground</string>
    </array>

    <key>RunAtLoad</key>
    <true/>

    <!-- Restart Tomo when it stops with a failure (a crash, a network error
         at start), not when it exits 0: a clean "tomo stop" or SIGTERM, or a
         start that failed on something only the person can fix (a bad token,
         a missing permission or program, a broken config). Retrying those
         every 30 seconds cannot help; "tomo restart" starts it again. -->
    <key>KeepAlive</key>
    <dict>
      <key>SuccessfulExit</key>
      <false/>
    </dict>

    <!-- Do not respawn faster than this. With KeepAlive and launchd's 10s
         default, a start that fails deterministically (a pid file held by a
         recycled pid, an uncaught exception on a bad config, a port already
         bound) relaunches six times a minute forever, filling the logs and
         burning CPU. 30s still recovers a real crash promptly. -->
    <key>ThrottleInterval</key>
    <integer>30</integer>

    <!-- How long launchd waits after SIGTERM before SIGKILL (default 20s).
         Tomo's shutdown drains channels, turns and transcripts, and gives up
         on its own after ${SHUTDOWN_DEADLINE_SEC}s; launchd's 20s would kill
         it mid-flush. The same bound "tomo stop" waits for. -->
    <key>ExitTimeOut</key>
    <integer>${EXIT_TIMEOUT_SEC}</integer>

    <!-- No AbandonProcessGroup: when Tomo exits, crashed or killed, launchd
         kills what is left of its process group (the imsg child, Claude CLI
         sessions, stdio MCP servers), which nothing else would reap. -->

    <!-- Tomo is what answers the owner's messages, so it is scheduled like
         an app in the foreground rather than as a background job: launchd
         would otherwise let it be throttled behind whatever heavy work
         (builds, simulators) happens to be running on the machine. -->
    <key>ProcessType</key>
    <string>Interactive</string>

    <key>EnvironmentVariables</key>
    <dict>
        <key>HOME</key>
        <string>${home}</string>
        <key>PATH</key>
        <string>${LAUNCH_AGENT_PATH}</string>
        <key>TOMO_LOG_FILE</key>
        <string>${tomoLogPath}</string>
    </dict>

    <key>StandardOutPath</key>
    <string>${stdoutPath}</string>

    <key>StandardErrorPath</key>
    <string>${stderrPath}</string>

    <key>WorkingDirectory</key>
    <string>${home}</string>
</dict>
</plist>
`;
}

function resolveCliPath(): string {
  const argv1 = process.argv[1];
  if (!argv1) {
    throw new Error("Cannot determine tomo CLI path (process.argv[1] is empty).");
  }
  try {
    return realpathSync(argv1);
  } catch {
    return argv1;
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** What a stale LaunchAgent is fixed with. Restarts the daemon. */
export const AUTOSTART_REINSTALL_COMMAND = "tomo autostart reinstall";

interface PathDeps {
  exists: (path: string) => boolean;
  realpath: (path: string) => string;
}

const defaultPathDeps: PathDeps = {
  exists: existsSync,
  realpath: (path) => realpathSync(path),
};

/**
 * A path to the running node binary that survives a package-manager upgrade.
 *
 * Under Homebrew `process.execPath` is a versioned keg
 * (`<prefix>/Cellar/node@24/24.11.1/bin/node`); written into the plist as is,
 * the daemon stops starting once an upgrade removes that keg. Homebrew keeps
 * two version-free links: `<prefix>/opt/<formula>` (same formula, so the major
 * version stays put) and `<prefix>/bin/node` (whatever node is linked). The
 * first that resolves to the running binary wins; anything else is returned
 * unchanged.
 */
export function stableNodePath(execPath: string, deps: PathDeps = defaultPathDeps): string {
  const match = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(execPath);
  if (!match) return execPath;
  const [, prefix, formula] = match;
  let target: string;
  try { target = deps.realpath(execPath); } catch { return execPath; }
  for (const candidate of [`${prefix}/opt/${formula}/bin/node`, `${prefix}/bin/node`]) {
    try {
      if (deps.exists(candidate) && deps.realpath(candidate) === target) return candidate;
    } catch { /* dangling link: try the next one */ }
  }
  return execPath;
}

export type PlistValue = string | number | boolean | PlistValue[] | { [key: string]: PlistValue };

/**
 * Whether the installed LaunchAgent restarts Tomo only after a failed exit
 * (`KeepAlive: { SuccessfulExit: false }`). Older plists say `KeepAlive: true`
 * and restart on any exit. False when there is no readable plist.
 */
export function installedPlistRestartsOnlyFailures(
  read: () => string = () => readFileSync(LAUNCH_AGENT_PLIST_PATH, "utf-8"),
): boolean {
  try {
    const keepAlive = parsePlist(read()).KeepAlive;
    // Only that one condition: launchd ORs any others (e.g. Crashed,
    // PathState) and may relaunch after a clean exit too.
    return typeof keepAlive === "object" && keepAlive !== null && !Array.isArray(keepAlive)
      && Object.keys(keepAlive).length === 1
      && (keepAlive as Record<string, PlistValue>).SuccessfulExit === false;
  } catch {
    return false;
  }
}

/**
 * Start the LaunchAgent's job if it is not running: `kickstart` (no `-k`, so
 * a running daemon is left alone), or `bootstrap` when the job is not loaded.
 * Returns at once; the caller waits for the daemon (awaitLaunchedDaemon).
 */
export async function startAutostartJob(): Promise<void> {
  if (!isMacOS()) throw new Error("Autostart is only supported on macOS.");
  if (!existsSync(LAUNCH_AGENT_PLIST_PATH)) {
    throw new Error("Autostart is not enabled. Run `tomo config` → Autostart to enable it, or `tomo start` to run manually.");
  }
  const domain = guiDomain();
  try {
    await runLaunchctl(["kickstart", `${domain}/${LAUNCH_AGENT_LABEL}`]);
  } catch {
    await runLaunchctl(["bootstrap", domain, LAUNCH_AGENT_PLIST_PATH]);
  }
}

/**
 * Parse the subset of the XML property-list format that `buildPlist` writes
 * (dict, array, string, integer, real, true, false). Not a general plist
 * reader; anything else throws, which the drift check reports as unreadable.
 */
export function parsePlist(xml: string): Record<string, PlistValue> {
  // Comments, the XML declaration and the DOCTYPE are tokens of their own
  // (so a comment containing ">" stays one token) and are then skipped.
  const tokens = xml
    .match(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<[^>]+>|[^<]+/g)
    ?.filter((t) => t.trim() !== "" && !t.startsWith("<!--") && !t.startsWith("<?") && !t.startsWith("<!DOCTYPE"))
    // `<true />` and `<true/>` are the same element; tools that rewrite
    // plists are free to emit either.
    .map((t) => (t.startsWith("<") ? t.replace(/\s+(\/?)>$/, "$1>") : t)) ?? [];
  let i = 0;
  const next = (): string => {
    const t = tokens[i++];
    if (t === undefined) throw new Error("unexpected end of plist");
    return t.trim();
  };
  const textUntil = (close: string): string => {
    let text = "";
    const token = tokens[i];
    if (token !== undefined && !token.startsWith("<")) { text = token; i++; }
    if (next() !== close) throw new Error(`expected ${close}`);
    return unescapeXml(text);
  };
  const value = (): PlistValue => {
    const open = next();
    switch (open) {
      case "<string>": return textUntil("</string>");
      case "<string/>": return "";
      case "<integer>":
      case "<real>": {
        const text = textUntil(open === "<integer>" ? "</integer>" : "</real>");
        const n = Number(text.trim());
        if (!Number.isFinite(n)) throw new Error(`bad number ${text}`);
        return n;
      }
      case "<true/>": return true;
      case "<false/>": return false;
      case "<array/>": return [];
      case "<dict/>": return {};
      case "<array>": {
        const items: PlistValue[] = [];
        while (tokens[i]?.trim() !== "</array>") items.push(value());
        i++;
        return items;
      }
      case "<dict>": {
        const dict: Record<string, PlistValue> = {};
        while (tokens[i]?.trim() !== "</dict>") {
          if (next() !== "<key>") throw new Error("expected <key>");
          const key = textUntil("</key>");
          dict[key] = value();
        }
        i++;
        return dict;
      }
      default: throw new Error(`unsupported plist element ${open}`);
    }
  };
  if (!next().startsWith("<plist")) throw new Error("not a plist");
  const root = value();
  // A file cut off after the root dict parses fine but launchd rejects it.
  if (next() !== "</plist>") throw new Error("expected </plist>");
  if (i !== tokens.length) throw new Error("content after </plist>");
  if (typeof root !== "object" || root === null || Array.isArray(root)) throw new Error("plist root is not a dict");
  return root;
}

/**
 * Where an installed LaunchAgent plist differs from the one this build would
 * write, one line per difference ("" means none). `samePath` decides whether
 * two spellings of the CLI script are the same file (a symlinked checkout);
 * the node path is compared literally on purpose, since a versioned keg and
 * its stable alias resolve to the same file today and only one survives an
 * upgrade.
 */
export function plistDrift(
  installed: string,
  rendered: string,
  samePath: (a: string, b: string) => boolean = (a, b) => a === b,
): string[] {
  // A binary plist (`plutil -convert binary1`) is valid for launchd but not
  // something this reader compares; say that rather than "unreadable".
  if (installed.startsWith("bplist")) {
    return ["installed plist is in binary format and was not compared (a reinstall writes it back as XML)"];
  }
  let have: Record<string, PlistValue>;
  try {
    have = parsePlist(installed);
  } catch (err) {
    return [`installed plist is unreadable (${(err as Error).message})`];
  }
  const want = parsePlist(rendered);
  const diffs: string[] = [];
  const show = (v: PlistValue | undefined): string => (v === undefined ? "missing" : JSON.stringify(v));
  const walk = (path: string, a: PlistValue | undefined, b: PlistValue | undefined): void => {
    if (path === "ProgramArguments[1]" && typeof a === "string" && typeof b === "string" && samePath(a, b)) return;
    const bothDicts = isDict(a) && isDict(b);
    if (bothDicts) {
      for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
        walk(path ? `${path}.${key}` : key, a[key], b[key]);
      }
      return;
    }
    if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
      a.forEach((item, idx) => walk(`${path}[${idx}]`, item, b[idx]));
      return;
    }
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      diffs.push(b === undefined ? `${path}: not expected (installed ${show(a)})` : `${path}: ${show(a)}, expected ${show(b)}`);
    }
  };
  walk("", have, want);
  return diffs;
}

function isDict(v: PlistValue | undefined): v is { [key: string]: PlistValue } {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export interface AutostartDrift {
  plistPath: string;
  differences: string[];
  reinstallCommand: string;
}

/**
 * Compare the installed LaunchAgent with what this build would install.
 * Null when autostart is off or the two agree. Never rewrites anything:
 * reinstalling restarts the daemon, so that is left to the owner.
 */
export function checkAutostartDrift(
  opts: { plistPath?: string; render?: () => string; readInstalled?: (path: string) => string } = {},
): AutostartDrift | null {
  const plistPath = opts.plistPath ?? LAUNCH_AGENT_PLIST_PATH;
  if (opts.plistPath === undefined && !isAutostartEnabled()) return null;
  let installed: string;
  try {
    installed = (opts.readInstalled ?? ((p: string) => readFileSync(p, "utf-8")))(plistPath);
  } catch (err) {
    // Gone between the existence check and the read: nothing installed.
    if (isEnoent(err)) return null;
    // Anything else is not "up to date": it could not be compared at all.
    return {
      plistPath,
      differences: [`installed plist could not be read (${(err as Error).message})`],
      reinstallCommand: AUTOSTART_REINSTALL_COMMAND,
    };
  }
  const differences = plistDrift(installed, (opts.render ?? (() => buildPlist()))(), sameFile);
  return differences.length === 0 ? null : { plistPath, differences, reinstallCommand: AUTOSTART_REINSTALL_COMMAND };
}

function sameFile(a: string, b: string): boolean {
  if (a === b) return true;
  try { return realpathSync(a) === realpathSync(b); } catch { return false; }
}

function unescapeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}
