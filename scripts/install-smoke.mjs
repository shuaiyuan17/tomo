/**
 * The release path (`npm run smoke:install`): the tarball `npm pack` makes is
 * installed into a fresh prefix as `npm install -g tomo-ai` would (production
 * dependencies resolved from the registry, the same lifecycle scripts), and
 * the installed `tomo` is run with a throwaway HOME:
 *
 * - `--version`, `--help`, `status`, `doctor` and `db check`, which need no
 *   model and no channel;
 * - `tomo start` with the web UI as the only channel, until the daemon reports
 *   itself running: pid file claimed, database migrated, the web process up
 *   and serving the built UI and an API call, the workspace defaults and
 *   bundled skills copied from the package; then `tomo stop`;
 * - the same start on a data directory an older Tomo left: a database at
 *   schema version 1, the cron jobs file that version kept, and a config in
 *   the old `identities` form with a retired key. It must migrate, import the
 *   jobs, keep the old rows and start.
 *
 * No credentials, no model call, no chat channel: a turn is the one thing it
 * cannot reach. Everything it makes is under one temp directory it removes,
 * and the only processes it stops are the ones it started.
 *
 * Options: `--no-build` packs the existing build; `--keep` leaves the temp
 * directory for a look after a failure.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = new Set(process.argv.slice(2));
const build = !argv.has("--no-build");
const keep = argv.has("--keep");

/** The whole run, install included; a hang ends here, with the cleanup. */
const OVERALL_TIMEOUT_MS = 10 * 60_000;
/** One `tomo` command; `start` waits for the daemon to settle within it. */
const COMMAND_TIMEOUT_MS = 90_000;
const STOP_WAIT_MS = 15_000;

/** Both configs name the owner "smoke" (one as `owner`, one in the old `identities` form). */
const OWNER_KEY = "dm:smoke";
const root = mkdtempSync(join(tmpdir(), "tomo-install-smoke-"));
/** Every home a daemon was started in: cleanup stops what each pid file names. */
const homes = [];
const started = Date.now();

function log(line) {
  process.stdout.write(`[install-smoke ${((Date.now() - started) / 1000).toFixed(1)}s] ${line}\n`);
}

class SmokeFailure extends Error {}

function check(condition, message) {
  if (!condition) throw new SmokeFailure(message);
}

/** Runs to completion; killed at the timeout, which counts as a failure. */
function run(command, args, { env, cwd = root, timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (err) => { stderr += String(err); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code: signal ? `killed (${signal})` : code, stdout, stderr });
    });
  });
}

function describe(result) {
  return `exit ${result.code}\n--- stdout\n${result.stdout.trim()}\n--- stderr\n${result.stderr.trim()}`;
}

async function expectExit(label, result, codes = [0]) {
  check(codes.includes(result.code), `${label}: expected exit ${codes.join(" or ")}, got ${describe(result)}`);
  log(`ok  ${label}`);
  return result;
}

/** Nothing of the caller's environment: no API key, token or Tomo override can leak into the installed Tomo. */
function cleanEnv(home) {
  const tmp = join(root, "tmp");
  mkdirSync(tmp, { recursive: true });
  return {
    PATH: [dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tmp,
    NO_COLOR: "1",
  };
}

function freePort() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePromise(port));
    });
  });
}

async function waitFor(label, timeoutMs, probe) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    check(Date.now() < deadline, `${label}: not true within ${timeoutMs / 1000}s`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function pidFrom(tomoHome) {
  try {
    const pid = Number.parseInt(readFileSync(join(tomoHome, "tomo.pid"), "utf8").split("\n")[0], 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch { return null; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; }
}

/** Runs a module in the installed package's context, with the throwaway HOME, and returns what it prints as JSON. */
async function inPackage(home, code) {
  const result = await run(process.execPath, ["--no-warnings", "--input-type=module", "-e", code], { env: cleanEnv(home) });
  check(result.code === 0, `helper script failed: ${describe(result)}`);
  return JSON.parse(result.stdout);
}

function sqliteRead(home, dbPath, body) {
  return inPackage(home, `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(${JSON.stringify(dbPath)}, { readOnly: true });
    const out = (() => { ${body} })();
    db.close();
    console.log(JSON.stringify(out));
  `);
}

// --- steps ---

function npmCacheDir() {
  // The caller's download cache, so a throwaway HOME does not mean a cold download.
  const result = spawnSync("npm", ["config", "get", "cache"], { cwd: repo, encoding: "utf8" });
  const dir = result.status === 0 ? result.stdout.trim() : "";
  return dir || join(root, "npm-cache");
}

async function buildAndPack() {
  if (build) await expectExit("npm run build", await run("npm", ["run", "build"], { cwd: repo, env: process.env, timeoutMs: 5 * 60_000 }));
  check(existsSync(join(repo, "dist", "cli.js")), "no build: dist/cli.js is missing (run without --no-build)");
  const packDir = join(root, "pack");
  mkdirSync(packDir);
  // No prepack/prepare/postpack script runs here (package.json has none);
  // prepublishOnly runs on publish only.
  const packed = await expectExit("npm pack", await run("npm", ["pack", "--json", "--pack-destination", packDir], { cwd: repo, env: process.env }));
  const [info] = JSON.parse(packed.stdout);
  log(`    ${info.filename}: ${info.entryCount} files, ${(info.size / 1e6).toFixed(1)} MB`);
  return join(packDir, info.filename);
}

async function install(tarball) {
  const prefix = join(root, "prefix");
  const npmHome = join(root, "npm-home");
  mkdirSync(npmHome);
  const env = { ...cleanEnv(npmHome), npm_config_cache: npmCacheDir(), npm_config_update_notifier: "false" };
  await expectExit("npm install -g <tarball> (fresh prefix, production dependencies)", await run(
    "npm", ["install", "--global", "--prefix", prefix, "--omit=dev", "--no-audit", "--no-fund", tarball],
    { env, timeoutMs: 6 * 60_000 },
  ));
  const bin = join(prefix, "bin", "tomo");
  const pkgDir = join(prefix, "lib", "node_modules", "tomo-ai");
  check(existsSync(bin), `the install put no tomo binary at ${bin}`);
  return { bin, pkgDir };
}

function writeConfig(tomoHome, config) {
  mkdirSync(tomoHome, { recursive: true });
  writeFileSync(join(tomoHome, "config.json"), `${JSON.stringify(config, null, 2)}\n`);
}

/** `tomo start` to a running daemon, every check that needs it running, then `tomo stop`. */
async function startAndStop(label, { bin, home }) {
  const tomoHome = join(home, ".tomo");
  const env = cleanEnv(home);
  homes.push(tomoHome);

  await expectExit(`${label}: tomo start`, await run(bin, ["start"], { env }));
  const pid = pidFrom(tomoHome);
  check(pid !== null && alive(pid), `${label}: after tomo start, the pid file names no live process`);

  // `tomo start` returns once every channel has settled; the report says how.
  const report = readJson(join(tomoHome, "data", "startup.json"));
  check(report?.pid === pid && report.state === "running", `${label}: startup report is not "running" for pid ${pid}: ${JSON.stringify(report)}`);
  check(report.channels?.web?.state === "up", `${label}: the web channel is not up: ${JSON.stringify(report.channels)}`);
  log(`ok  ${label}: daemon ${pid} claimed its pid file and reports running, web channel up`);

  // The owner's session is created before any channel starts: the owner was read from this config.
  const registry = readJson(join(tomoHome, "data", "sessions", "_sessions.json"));
  check(registry?.sessions?.some((s) => s.channelKey === OWNER_KEY), `${label}: no ${OWNER_KEY} session in the registry: ${JSON.stringify(registry)}`);

  const web = await waitFor(`${label}: web process running`, 15_000, () => {
    const status = readJson(join(tomoHome, "web-status.json"));
    return status?.state === "running" && status.daemonPid === pid ? status : null;
  });
  const link = readFileSync(join(tomoHome, "web-access.log"), "utf8").split("\n").find((l) => l.startsWith("http://127.0.0.1:"));
  check(link, `${label}: web-access.log has no local link`);
  const url = new URL(link);
  check(Number(url.port) === web.port, `${label}: the link's port ${url.port} is not the web process's ${web.port}`);

  const page = await fetch(link);
  const html = await page.text();
  check(page.status === 200 && html.includes("<title>Tomo</title>"), `${label}: GET / answered ${page.status}, not the built UI`);
  const script = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
  check(script, `${label}: the served page names no /assets/*.js`);
  const asset = await fetch(new URL(script, url.origin));
  const assetBody = await asset.arrayBuffer();
  check(asset.status === 200 && assetBody.byteLength > 1000, `${label}: GET ${script} answered ${asset.status} (${assetBody.byteLength} bytes)`);
  const boot = await fetch(`${url.origin}/api/v1/bootstrap${url.search}`, { headers: { "x-tomo-request": "1", "sec-fetch-site": "same-origin" } });
  check(boot.status === 200, `${label}: GET /api/v1/bootstrap answered ${boot.status}`);
  log(`ok  ${label}: web UI served from the package (page, ${script}, bootstrap API)`);

  await expectExit(`${label}: tomo status (running)`, await run(bin, ["status"], { env }));

  await expectExit(`${label}: tomo stop`, await run(bin, ["stop"], { env }));
  await waitFor(`${label}: daemon ${pid} exited`, STOP_WAIT_MS, () => !alive(pid));
  check(!existsSync(join(tomoHome, "tomo.pid")), `${label}: the pid file is still there after tomo stop`);
  const stopped = readJson(join(tomoHome, "data", "startup.json"));
  check(stopped?.state === "stopped", `${label}: startup report after stop is ${JSON.stringify(stopped?.state)}, not "stopped"`);
  check(!alive(web.pid), `${label}: the web process ${web.pid} outlived the daemon`);
  log(`ok  ${label}: stopped cleanly (pid file released, report "stopped", web process gone)`);
}

async function latestSchema(home, pkgDir) {
  return inPackage(home, `
    const { TOMO_DB_MIGRATIONS } = await import(${JSON.stringify(pathToFileURL(join(pkgDir, "dist", "db", "schema.js")).href)});
    console.log(JSON.stringify(Math.max(...TOMO_DB_MIGRATIONS.map((m) => m.version))));
  `);
}

async function freshHome({ bin, pkgDir }) {
  const home = join(root, "fresh", "home");
  mkdirSync(home, { recursive: true });
  const tomoHome = join(home, ".tomo");
  const env = cleanEnv(home);

  const version = await expectExit("tomo --version", await run(bin, ["--version"], { env }));
  const want = readJson(join(repo, "package.json")).version;
  check(version.stdout.trim() === want, `tomo --version printed ${JSON.stringify(version.stdout.trim())}, package.json says ${want}`);
  const help = await expectExit("tomo --help", await run(bin, ["--help"], { env }));
  check(/^\s+start\b/m.test(help.stdout), "tomo --help lists no start command");
  await expectExit("tomo status (not set up)", await run(bin, ["status"], { env }));

  writeConfig(tomoHome, { owner: { name: "smoke" }, web: { enabled: true, port: await freePort() } });
  // Fails on what a throwaway home lacks (a Claude login); the config check must pass.
  const doctor = await expectExit("tomo doctor", await run(bin, ["doctor"], { env }), [0, 1]);
  check(/✓ Config\s+valid/.test(doctor.stdout), `tomo doctor did not find the config valid:\n${doctor.stdout}`);

  await startAndStop("fresh home", { bin, home });

  const workspace = join(tomoHome, "workspace");
  const continuity = join(workspace, "CONTINUITY.md");
  check(existsSync(continuity), "fresh home: the start copied no CONTINUITY.md into the workspace (is defaults/ in the package?)");
  check(readFileSync(continuity, "utf8") === readFileSync(join(pkgDir, "defaults", "CONTINUITY.md"), "utf8"),
    "fresh home: the workspace's CONTINUITY.md is not the package's default");
  const skills = readdirSync(join(pkgDir, "defaults", "skills"), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  check(skills.length > 0, "the package has no bundled skills under defaults/skills");
  for (const skill of skills) {
    check(existsSync(join(workspace, ".claude", "skills", `tomo-${skill}`, "SKILL.md")), `fresh home: bundled skill tomo-${skill} was not installed`);
  }
  log(`ok  fresh home: workspace defaults and ${skills.length} bundled skills copied from the package`);

  const latest = await latestSchema(home, pkgDir);
  const dbPath = join(tomoHome, "data", "tomo.db");
  const schemaVersion = await sqliteRead(home, dbPath, `return db.prepare("PRAGMA user_version").get().user_version;`);
  check(schemaVersion === latest, `fresh home: database at schema version ${schemaVersion}, the package's latest is ${latest}`);
  await expectExit("fresh home: tomo db check", await run(bin, ["db", "check"], { env }));
  log(`ok  fresh home: database created at schema version ${latest}`);
}

const OLD_JOB_ID = "smoke-old-job";
const OLD_NOTE = "A note an older Tomo queued for the owner's next turn.";

/** What a Tomo at schema version 1 left: cron still in its jobs file, an owner from `identities`, a retired key. */
async function oldDataDir({ bin, pkgDir }) {
  const home = join(root, "upgrade", "home");
  const tomoHome = join(home, ".tomo");
  const dataDir = join(tomoHome, "data");
  const dbPath = join(dataDir, "tomo.db");
  mkdirSync(join(dataDir, "cron"), { recursive: true });

  // Migrations are append-only and frozen (src/db/schema.ts): the first one
  // in the package builds the same database a version-1 Tomo did.
  await inPackage(home, `
    const { openTomoDb } = await import(${JSON.stringify(pathToFileURL(join(pkgDir, "dist", "db", "index.js")).href)});
    const { TOMO_DB_MIGRATIONS } = await import(${JSON.stringify(pathToFileURL(join(pkgDir, "dist", "db", "schema.js")).href)});
    const db = openTomoDb(${JSON.stringify(dbPath)}, { migrations: TOMO_DB_MIGRATIONS.filter((m) => m.version === 1) });
    db.run("INSERT INTO pending_notes (session_key, position, note) VALUES (?, ?, ?)", ${JSON.stringify(OWNER_KEY)}, 0, ${JSON.stringify(OLD_NOTE)});
    console.log(JSON.stringify(db.schemaVersion()));
    db.close();
  `);
  writeFileSync(join(dataDir, "cron", "jobs.json"), JSON.stringify({ version: 1, revision: 1, jobs: [{
    id: OLD_JOB_ID, name: "Old weekly review", enabled: true, schedule: { kind: "every", everyMs: 7 * 24 * 3_600_000 },
    message: "weekly review", sessionKey: OWNER_KEY, deleteAfterRun: false, createdAt: 1, nextRunAt: 4_102_444_800_000,
    lastRunAt: null, lastStatus: null,
  }] }));
  writeConfig(tomoHome, {
    identities: [{ name: "Smoke", channels: { telegram: "100200300" } }],
    maxTurns: 40,
    web: { enabled: true, port: await freePort() },
  });
  const before = await sqliteRead(home, dbPath, `return db.prepare("PRAGMA user_version").get().user_version;`);
  check(before === 1, `old data directory: the fixture database is at version ${before}, not 1`);
  log("ok  old data directory: database at schema version 1, cron jobs file, identities config");

  await startAndStop("old data directory", { bin, home });

  const latest = await latestSchema(home, pkgDir);
  const after = await sqliteRead(home, dbPath, `return {
    version: db.prepare("PRAGMA user_version").get().user_version,
    notes: db.prepare("SELECT note FROM pending_notes WHERE session_key = ?").all(${JSON.stringify(OWNER_KEY)}).map((r) => r.note),
    jobs: db.prepare("SELECT id FROM cron_jobs").all().map((r) => r.id),
  };`);
  check(after.version === latest, `old data directory: database at version ${after.version} after the start, the package's latest is ${latest}`);
  check(after.notes.length === 1 && after.notes[0] === OLD_NOTE, `old data directory: the version-1 pending note did not survive: ${JSON.stringify(after.notes)}`);
  check(after.jobs.length === 1 && after.jobs[0] === OLD_JOB_ID, `old data directory: the cron jobs file was not imported: ${JSON.stringify(after.jobs)}`);
  const placeholder = readJson(join(dataDir, "cron", "jobs.json"));
  check(typeof placeholder?.movedToDatabase === "string" && !("jobs" in placeholder), "old data directory: the cron jobs file was not replaced by its placeholder");
  await expectExit("old data directory: tomo db check", await run(bin, ["db", "check"], { env: cleanEnv(home) }));
  log(`ok  old data directory: migrated 1 -> ${latest}, old rows kept, cron jobs imported`);
}

// --- cleanup ---

/** Synchronous, so the overall timeout and a signal can run it too. Only daemons started in this run's homes are signalled. */
function cleanup() {
  for (const tomoHome of homes) {
    const pid = pidFrom(tomoHome);
    if (pid === null || !alive(pid)) continue;
    log(`cleanup: stopping daemon ${pid} and its children`);
    // `tomo start` spawns the daemon detached, so it leads its own process group.
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      try { process.kill(-pid, signal); } catch { try { process.kill(pid, signal); } catch { /* gone */ } }
      const deadline = Date.now() + (signal === "SIGTERM" ? STOP_WAIT_MS : 2_000);
      while (alive(pid) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      if (!alive(pid)) break;
    }
  }
  if (keep) log(`kept ${root}`);
  else rmSync(root, { recursive: true, force: true });
}

function printDaemonLogs() {
  for (const tomoHome of homes) {
    for (const name of ["tomo.err", "tomo.log"]) {
      const path = join(tomoHome, "logs", name);
      if (!existsSync(path)) continue;
      const lines = readFileSync(path, "utf8").trimEnd().split("\n");
      process.stderr.write(`--- ${path} (last ${Math.min(lines.length, 60)} lines)\n${lines.slice(-60).join("\n")}\n`);
    }
  }
}

const overall = setTimeout(() => {
  process.stderr.write(`install-smoke: FAILED, still running after ${OVERALL_TIMEOUT_MS / 60_000} minutes\n`);
  printDaemonLogs();
  cleanup();
  process.exit(1);
}, OVERALL_TIMEOUT_MS);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => { cleanup(); process.exit(1); });
}

let failed = false;
try {
  log(`temp directory ${root}`);
  const tarball = await buildAndPack();
  const installed = await install(tarball);
  await freshHome(installed);
  await oldDataDir(installed);
  log(`passed in ${((Date.now() - started) / 1000).toFixed(1)}s`);
} catch (err) {
  failed = true;
  process.stderr.write(`install-smoke: FAILED\n${err instanceof SmokeFailure ? err.message : err?.stack ?? err}\n`);
  printDaemonLogs();
} finally {
  clearTimeout(overall);
  cleanup();
}
process.exit(failed ? 1 : 0);
