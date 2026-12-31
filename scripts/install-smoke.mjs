/**
 * The release path (`npm run smoke:install`): the tarball `npm pack` makes is
 * installed into a fresh prefix and the installed `tomo` is run with a
 * throwaway HOME, no credentials, no model and no chat channel.
 *
 * Two ways to install, which prove different things:
 *
 * - default (the PR gate): the tarball is extracted to
 *   `<prefix>/lib/node_modules/tomo-ai`, the repository's package-lock.json is
 *   put beside it and `npm ci --omit=dev` installs the production dependencies
 *   it pins. Deterministic: an upstream release or a registry outage cannot
 *   change the result past the download. It proves what the tarball holds and
 *   that the pinned production dependencies are enough. It does not prove the
 *   `bin` link npm would make (the script links it itself; it checks instead
 *   that `bin` names a file in the tarball that starts with a node shebang),
 *   nor that today's releases of the dependency ranges work.
 * - `--fresh`: `npm install --global --prefix <prefix> <tarball>`, exactly
 *   what a user runs: dependencies resolved from the registry today, npm's
 *   own bin link. Proves what a user installing now gets; it turns red when an
 *   upstream release breaks Tomo, which is no fault of a pull request.
 *
 * Then, for either:
 *
 * - every file the repository tracks under defaults/, contrib/ and native/,
 *   and every file of the built web UI, is in the installed package;
 * - every import in the installed dist/ (static, and dynamic with a literal
 *   specifier) resolves inside the installed tree, so a runtime dependency
 *   left in devDependencies is caught even in a module loaded only later. A
 *   computed `import(name)` cannot be seen;
 * - `--version`, `--help`, `status`, `doctor` and `db check`, which need no
 *   model and no channel;
 * - `tomo start` with the web UI as the only channel, until the daemon reports
 *   itself running: pid file claimed, owner session created, database
 *   migrated, the web process up and serving the page, every file the page
 *   links to and the bootstrap API (naming the room page, which it does only
 *   when it could read it), the workspace defaults and bundled skills copied;
 *   then `tomo stop`, after which nothing it started is left running;
 * - the same start with the built web UI taken out of the installed package:
 *   the start still succeeds, but the report, web-status.json, `tomo start`
 *   and `tomo doctor` all say the web UI is not reachable and why, and nothing
 *   calls it up;
 * - the same start on the data directory Tomo 0.15 left (no database: cron
 *   jobs, pending notes and the inbox in their files, the owner in the
 *   `identities` form, a retired key) and on the one 0.16 left (database at
 *   schema version 3, the inbox still in its file). Each must migrate, import
 *   the files, keep the rows and start.
 *
 * It cannot reach a turn. Everything it makes is under one temp directory it
 * removes (npm's logs too), and it stops only processes whose command line
 * names that directory.
 *
 * Options: `--fresh` (above), `--no-build` packs the existing build, `--keep`
 * leaves the temp directory for a look after a failure.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = new Set(process.argv.slice(2));
const build = !argv.has("--no-build");
const keep = argv.has("--keep");
const fresh = argv.has("--fresh");

/** Well inside the CI job's own limit, which also covers checkout, setup and `npm ci`. */
const OVERALL_TIMEOUT_MS = 6 * 60_000;
/** One `tomo` command; `start` waits for the daemon to settle within it. */
const COMMAND_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 3 * 60_000;
const STOP_WAIT_MS = 15_000;
/** A CI runner stops a cancelled step about 10 s after its SIGINT. */
const SIGNAL_STOP_WAIT_MS = 3_000;

/**
 * Tracked files under the checked folders that are deliberately not shipped,
 * each with its reason. npm never packs a `.npmignore` itself, and nothing
 * under node_modules is tracked; a file a `.npmignore` leaves out on purpose
 * goes here.
 */
const NOT_SHIPPED = new Map([]);
const SHIPPED_FOLDERS = ["defaults", "contrib", "native"];

/** Real path: processes started here see it resolved, and are found by it. */
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "tomo-install-smoke-")));
/** Every config names the owner "smoke" (as `owner`, or in the old `identities` form). */
const OWNER_KEY = "dm:smoke";
const OWNER_TELEGRAM_ID = "100200300";
/** `run()` children still going: a timeout or a signal kills them. */
const children = new Set();
const started = Date.now();
const tomoHomes = [];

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
    children.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (err) => { stderr += String(err); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      children.delete(child);
      resolvePromise({ code: signal ? `killed (${signal})` : code, stdout, stderr });
    });
  });
}

function describe(result) {
  return `exit ${result.code}\n--- stdout\n${result.stdout.trim()}\n--- stderr\n${result.stderr.trim()}`;
}

function expectExit(label, result, codes = [0]) {
  check(codes.includes(result.code), `${label}: expected exit ${codes.join(" or ")}, got ${describe(result)}`);
  log(`ok  ${label}`);
  return result;
}

const stubBin = join(root, "stub-bin");
const securityCalled = join(root, "security-called");

/**
 * Stand-ins for what is not scoped by HOME. On macOS the Claude login is read
 * from the login Keychain with `security` (src/agent/usage-credentials.ts,
 * looked up on PATH): this one answers "not found" and leaves a mark. The
 * Tailscale CLI would describe this machine's tailnet: TOMO_TAILSCALE_CLI
 * names a file that does not exist, so it reads as not installed.
 */
function writeStubs() {
  mkdirSync(stubBin, { recursive: true });
  writeFileSync(join(stubBin, "security"), [
    "#!/bin/sh",
    `: > '${securityCalled}'`,
    "echo 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.' >&2",
    "exit 44",
    "",
  ].join("\n"), { mode: 0o755 });
}

/** Nothing of the caller's environment: no API key, token or Tomo override can leak into the installed Tomo. */
function cleanEnv(home) {
  const tmp = join(root, "tmp");
  mkdirSync(tmp, { recursive: true });
  return {
    PATH: [stubBin, dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    HOME: home,
    TMPDIR: tmp,
    NO_COLOR: "1",
    TOMO_TAILSCALE_CLI: join(root, "no-tailscale"),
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
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  } catch { return null; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; }
}

/** Every process whose command line names this run's temp directory: the daemons, their children, the commands in flight. */
function ourProcesses() {
  const ps = spawnSync("ps", ["-eww", "-o", "pid=,command="], { encoding: "utf8" });
  if (ps.status !== 0) return [];
  return ps.stdout.split("\n").flatMap((line) => {
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) return [];
    const pid = Number(match[1]);
    return pid > 1 && pid !== process.pid && match[2].includes(root) ? [{ pid, command: match[2] }] : [];
  });
}

function filesUnder(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) out.push(join(entry.parentPath, entry.name));
  }
  return out;
}

/** Runs a module with the throwaway HOME and returns what it prints as JSON. */
async function nodeJson(home, code) {
  const result = await run(process.execPath, ["--no-warnings", "--input-type=module", "-e", code], { env: cleanEnv(home) });
  check(result.code === 0, `helper script failed: ${describe(result)}`);
  return JSON.parse(result.stdout);
}

function sqliteRead(home, dbPath, body) {
  return nodeJson(home, `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(${JSON.stringify(dbPath)}, { readOnly: true });
    const out = (() => { ${body} })();
    db.close();
    console.log(JSON.stringify(out));
  `);
}

// --- build, pack, install ---

function npmEnv(base) {
  // The caller's download cache, so a throwaway HOME is not a cold download; the logs stay here.
  const cache = spawnSync("npm", ["config", "get", "cache"], { cwd: repo, encoding: "utf8" });
  const dir = cache.status === 0 ? cache.stdout.trim() : "";
  return { ...base, npm_config_cache: dir || join(root, "npm-cache"), npm_config_logs_dir: join(root, "npm-logs"), npm_config_update_notifier: "false" };
}

async function buildAndPack() {
  if (build) expectExit("npm run build", await run("npm", ["run", "build"], { cwd: repo, env: process.env, timeoutMs: 3 * 60_000 }));
  check(existsSync(join(repo, "dist", "cli.js")), "no build: dist/cli.js is missing (run without --no-build)");
  const packDir = join(root, "pack");
  mkdirSync(packDir);
  // Pack runs a prepack, prepare or postpack script if package.json has one
  // (prepublishOnly runs on publish only). It publishes nothing.
  const packed = expectExit("npm pack", await run("npm", ["pack", "--json", "--pack-destination", packDir], { cwd: repo, env: npmEnv(process.env) }));
  const [info] = JSON.parse(packed.stdout);
  log(`    ${info.filename}: ${info.entryCount} files, ${(info.size / 1e6).toFixed(1)} MB`);
  return join(packDir, info.filename);
}

/** `bin` names a file in the package that node runs. */
function checkBin(pkgDir) {
  const { bin } = readJson(join(pkgDir, "package.json")) ?? {};
  const target = typeof bin === "string" ? bin : bin?.tomo;
  check(typeof target === "string", `the packed package.json has no bin for tomo: ${JSON.stringify(bin)}`);
  const file = join(pkgDir, target);
  check(existsSync(file), `bin.tomo names ${target}, which is not in the package`);
  check(readFileSync(file, "utf8").startsWith("#!/usr/bin/env node\n"), `bin.tomo (${target}) does not start with a node shebang`);
  return target;
}

async function install(tarball) {
  const prefix = join(root, "prefix");
  const pkgDir = join(prefix, "lib", "node_modules", "tomo-ai");
  const bin = join(prefix, "bin", "tomo");
  const npmHome = join(root, "npm-home");
  mkdirSync(npmHome);
  const env = npmEnv(cleanEnv(npmHome));
  if (fresh) {
    expectExit("npm install -g <tarball> (registry resolution, as a user installs)", await run(
      "npm", ["install", "--global", "--prefix", prefix, "--omit=dev", "--no-audit", "--no-fund", tarball],
      { env, timeoutMs: INSTALL_TIMEOUT_MS },
    ));
    check(existsSync(bin), `npm made no tomo binary at ${bin}`);
    checkBin(pkgDir);
  } else {
    mkdirSync(pkgDir, { recursive: true });
    expectExit("extract the tarball", await run("tar", ["-xzf", tarball, "-C", pkgDir, "--strip-components=1"], { env }));
    const target = checkBin(pkgDir);
    copyFileSync(join(repo, "package-lock.json"), join(pkgDir, "package-lock.json"));
    expectExit("npm ci --omit=dev (the lockfile's production dependencies)", await run(
      "npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: pkgDir, env, timeoutMs: INSTALL_TIMEOUT_MS },
    ));
    chmodSync(join(pkgDir, target), 0o755);
    mkdirSync(dirname(bin), { recursive: true });
    symlinkSync(relative(dirname(bin), join(pkgDir, target)), bin);
  }
  return { bin, pkgDir, prefix };
}

// --- what the package holds ---

function checkPackageFiles(pkgDir) {
  const tracked = spawnSync("git", ["ls-files", "-z", "--", ...SHIPPED_FOLDERS], { cwd: repo, encoding: "utf8" });
  check(tracked.status === 0, `git ls-files failed (the script reads the repository's tracked files): ${tracked.stderr}`);
  const expected = tracked.stdout.split("\0").filter(Boolean)
    .filter((path) => basename(path) !== ".npmignore" && !path.split("/").includes("node_modules") && !NOT_SHIPPED.has(path));
  check(expected.length > 0, `git tracks no files under ${SHIPPED_FOLDERS.join(", ")}`);
  const missing = expected.filter((path) => !existsSync(join(pkgDir, path)));
  check(missing.length === 0, `tracked files missing from the installed package:\n  ${missing.join("\n  ")}`);

  check(existsSync(join(pkgDir, "dist", "claude-pin.json")), "the installed package does not say which Claude Code to download (dist/claude-pin.json)");

  const builtAssets = join(repo, "dist", "web-assets");
  const assets = filesUnder(builtAssets).map((file) => relative(builtAssets, file));
  check(assets.includes("index.html"), "the build has no dist/web-assets/index.html");
  const missingAssets = assets.filter((file) => !existsSync(join(pkgDir, "dist", "web-assets", file)));
  check(missingAssets.length === 0, `built web UI files missing from the installed package:\n  ${missingAssets.join("\n  ")}`);
  log(`ok  the package holds all ${expected.length} tracked files of ${SHIPPED_FOLDERS.join(", ")} and all ${assets.length} built web UI files`);
}

/** The installed package directory for a bare specifier, looked for from `fromDir` up to the prefix and no further. */
function packageDirFor(name, fromDir, prefix) {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    if (dir === prefix || !dir.startsWith(prefix + sep)) return null;
  }
}

function subpathResolves(pkgDir, subpath) {
  const pkg = readJson(join(pkgDir, "package.json")) ?? {};
  if (pkg.exports && typeof pkg.exports === "object" && !Array.isArray(pkg.exports) && Object.keys(pkg.exports).some((k) => k.startsWith("."))) {
    const key = `./${subpath}`;
    return Object.keys(pkg.exports).some((k) => {
      if (k === key) return true;
      const star = k.indexOf("*");
      return star !== -1 && key.startsWith(k.slice(0, star)) && key.endsWith(k.slice(star + 1));
    });
  }
  const base = join(pkgDir, subpath);
  return [base, `${base}.js`, join(base, "index.js")].some((path) => existsSync(path));
}

/** Every import the installed dist/ makes, resolved in the installed tree only. */
function checkImports(pkgDir, prefix) {
  // The repository's TypeScript, only for its lexer: what is an import, not a comment or a string.
  const ts = createRequire(join(repo, "package.json"))("typescript");
  const dist = join(pkgDir, "dist");
  const webAssets = join(dist, "web-assets") + sep;
  const files = filesUnder(dist).filter((file) => /\.[cm]?js$/.test(file) && !file.startsWith(webAssets));
  const unresolved = [];
  let specifiers = 0;
  for (const file of files) {
    for (const { fileName: spec } of ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles) {
      specifiers++;
      if (spec.startsWith("node:") || isBuiltin(spec)) continue;
      let ok;
      if (spec.startsWith(".") || spec.startsWith("/")) {
        ok = existsSync(resolve(dirname(file), spec));
      } else {
        const parts = spec.split("/");
        const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
        const subpath = parts.slice(spec.startsWith("@") ? 2 : 1).join("/");
        const found = packageDirFor(name, dirname(file), prefix);
        ok = found !== null && (subpath === "" || subpathResolves(found, subpath));
      }
      if (!ok) unresolved.push(`${relative(pkgDir, file)}: ${spec}`);
    }
  }
  check(files.length > 0, "the installed package has no dist/**/*.js");
  check(unresolved.length === 0, `imports that do not resolve in the installed package:\n  ${unresolved.slice(0, 30).join("\n  ")}${unresolved.length > 30 ? `\n  … and ${unresolved.length - 30} more` : ""}`);
  log(`ok  all ${specifiers} import specifiers in ${files.length} installed dist files resolve in the installed tree`);
}

// --- the daemon ---

function writeConfig(tomoHome, config) {
  mkdirSync(tomoHome, { recursive: true });
  writeFileSync(join(tomoHome, "config.json"), `${JSON.stringify(config, null, 2)}\n`);
}

/** `tomo start`, retried once on a new port when the chosen one was taken between choosing and binding. */
async function startDaemon(label, { bin, home }) {
  const tomoHome = join(home, ".tomo");
  const env = cleanEnv(home);
  for (let attempt = 1; ; attempt++) {
    const result = await run(bin, ["start"], { env });
    const web = readJson(join(tomoHome, "web-status.json"));
    if (attempt === 1 && /EADDRINUSE|port in use|already in use/i.test(`${web?.lastError ?? ""}\n${result.stdout}\n${result.stderr}`)) {
      log(`    ${label}: the web port was taken; starting again on another`);
      expectExit(`${label}: tomo stop (before the retry)`, await run(bin, ["stop"], { env }));
      const config = readJson(join(tomoHome, "config.json"));
      writeConfig(tomoHome, { ...config, web: { ...config.web, port: await freePort() } });
      continue;
    }
    return expectExit(`${label}: tomo start`, result);
  }
}

/** `tomo start` to a running daemon, every check that needs it running, then `tomo stop`. */
async function startAndStop(label, { bin, home }) {
  const tomoHome = join(home, ".tomo");
  const env = cleanEnv(home);
  tomoHomes.push(tomoHome);

  await startDaemon(label, { bin, home });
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
  const linked = [...new Set([...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]))];
  check(linked.some((path) => path.startsWith("/assets/") && path.endsWith(".js")), `${label}: the served page names no /assets/*.js`);
  for (const path of linked) {
    const response = await fetch(new URL(path, url.origin));
    const body = await response.arrayBuffer();
    check(response.status === 200 && body.byteLength > 0, `${label}: GET ${path} (linked from the page) answered ${response.status} with ${body.byteLength} bytes`);
  }
  const boot = await fetch(`${url.origin}/api/v1/bootstrap${url.search}`, { headers: { "x-tomo-request": "1", "sec-fetch-site": "same-origin" } });
  const bootText = await boot.text();
  check(boot.status === 200, `${label}: GET /api/v1/bootstrap answered ${boot.status}`);
  // Bootstrap names the room page by its hash only when the web process could read it from the package.
  check(/"homePage":"[0-9a-f]{64}"/.test(bootText), `${label}: bootstrap names no room page (dist/web-assets/home-page.html)`);
  log(`ok  ${label}: web UI served from the package (page, ${linked.length} linked files, room page, bootstrap API)`);

  const status = expectExit(`${label}: tomo status (running)`, await run(bin, ["status"], { env }));
  check(status.stdout.includes(`running (PID ${pid}`), `${label}: tomo status does not say it is running as ${pid}:\n${status.stdout}`);

  await stopAndCheck(label, { bin, home, pid });
}

/** `tomo stop`, then: the daemon gone, its pid file released, its report "stopped", nothing it started left running. */
async function stopAndCheck(label, { bin, home, pid }) {
  const tomoHome = join(home, ".tomo");
  const env = cleanEnv(home);
  expectExit(`${label}: tomo stop`, await run(bin, ["stop"], { env }));
  await waitFor(`${label}: daemon ${pid} exited`, STOP_WAIT_MS, () => !alive(pid));
  check(!existsSync(join(tomoHome, "tomo.pid")), `${label}: the pid file is still there after tomo stop`);
  const stopped = readJson(join(tomoHome, "data", "startup.json"));
  check(stopped?.state === "stopped", `${label}: startup report after stop is ${JSON.stringify(stopped?.state)}, not "stopped"`);
  const left = await waitFor(`${label}: nothing it started left running`, 5_000, () => (ourProcesses().length === 0 ? [] : null))
    .catch(() => ourProcesses());
  check(left.length === 0, `${label}: still running after tomo stop:\n  ${left.map((p) => `${p.pid} ${p.command}`).join("\n  ")}`);
  log(`ok  ${label}: stopped cleanly (pid file released, report "stopped", nothing left running)`);
}

async function latestSchema(home, pkgDir) {
  return nodeJson(home, `
    const { TOMO_DB_MIGRATIONS } = await import(${JSON.stringify(pathToFileURL(join(pkgDir, "dist", "db", "schema.js")).href)});
    console.log(JSON.stringify(Math.max(...TOMO_DB_MIGRATIONS.map((m) => m.version))));
  `);
}

async function freshHome({ bin, pkgDir }) {
  const home = join(root, "fresh", "home");
  mkdirSync(home, { recursive: true });
  const tomoHome = join(home, ".tomo");
  const env = cleanEnv(home);

  const version = expectExit("tomo --version", await run(bin, ["--version"], { env }));
  const want = readJson(join(repo, "package.json")).version;
  check(version.stdout.trim() === want, `tomo --version printed ${JSON.stringify(version.stdout.trim())}, package.json says ${want}`);
  const help = expectExit("tomo --help", await run(bin, ["--help"], { env }));
  check(/^\s+start\b/m.test(help.stdout), "tomo --help lists no start command");
  const notSetUp = expectExit("tomo status (not set up)", await run(bin, ["status"], { env }));
  check(notSetUp.stdout.includes("not running"), `tomo status before any start does not say "not running":\n${notSetUp.stdout}`);

  writeConfig(tomoHome, { owner: { name: "smoke" }, web: { enabled: true, port: await freePort() } });
  // Fails on what a throwaway home lacks (a Claude login); the config check must pass.
  const doctor = expectExit("tomo doctor", await run(bin, ["doctor"], { env }), [0, 1]);
  check(/✓ Config\s+valid/.test(doctor.stdout), `tomo doctor did not find the config valid:\n${doctor.stdout}`);
  if (process.platform === "darwin") check(existsSync(securityCalled), "tomo doctor did not ask the stand-in `security`: it may have read the real Keychain");

  await startAndStop("fresh home", { bin, home });

  const workspace = join(tomoHome, "workspace");
  const continuity = join(workspace, "CONTINUITY.md");
  check(existsSync(continuity), "fresh home: the start copied no CONTINUITY.md into the workspace");
  check(readFileSync(continuity, "utf8") === readFileSync(join(repo, "defaults", "CONTINUITY.md"), "utf8"),
    "fresh home: the workspace's CONTINUITY.md is not the repository's default");
  const skills = readdirSync(join(repo, "defaults", "skills"), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  check(skills.length > 0, "the repository has no bundled skills under defaults/skills");
  for (const skill of skills) {
    check(existsSync(join(workspace, ".claude", "skills", `tomo-${skill}`, "SKILL.md")), `fresh home: bundled skill tomo-${skill} was not installed`);
  }
  log(`ok  fresh home: workspace defaults and all ${skills.length} bundled skills of the repository installed`);

  const latest = await latestSchema(home, pkgDir);
  const dbPath = join(tomoHome, "data", "tomo.db");
  const schemaVersion = await sqliteRead(home, dbPath, `return db.prepare("PRAGMA user_version").get().user_version;`);
  check(schemaVersion === latest, `fresh home: database at schema version ${schemaVersion}, the package's latest is ${latest}`);
  expectExit("fresh home: tomo db check", await run(bin, ["db", "check"], { env }));
  log(`ok  fresh home: database created at schema version ${latest}`);
}

/** The installed package without its built web UI: Tomo starts, and every surface says the web UI is not reachable. */
async function noWebUi({ bin, pkgDir }) {
  const label = "package without its web UI";
  const assets = join(pkgDir, "dist", "web-assets");
  const home = join(root, "no-web-ui", "home");
  const tomoHome = join(home, ".tomo");
  const env = cleanEnv(home);
  tomoHomes.push(tomoHome);
  renameSync(assets, `${assets}-moved`);
  try {
    writeConfig(tomoHome, { owner: { name: "smoke" }, web: { enabled: true, port: await freePort() } });
    const started = await startDaemon(label, { bin, home });
    const pid = pidFrom(tomoHome);
    check(pid !== null && alive(pid), `${label}: after tomo start, the pid file names no live process`);
    check(/✗ web — This Tomo install has no web UI files/.test(started.stdout) && !started.stdout.includes("Open Tomo in your browser"),
      `${label}: tomo start does not say the web UI has no files, or still prints its link:\n${started.stdout}`);
    const report = readJson(join(tomoHome, "data", "startup.json"));
    check(report?.pid === pid && report.state === "running", `${label}: startup report is not "running" for pid ${pid}: ${JSON.stringify(report)}`);
    check(report.channels?.web?.state === "down" && /no web UI files/.test(report.channels.web.problem?.reason ?? ""),
      `${label}: the report does not say the web channel is down for its missing files: ${JSON.stringify(report.channels)}`);
    await waitFor(`${label}: web-status.json names the missing files`, 15_000, () => {
      const status = readJson(join(tomoHome, "web-status.json"));
      return status?.daemonPid === pid && status.state !== "running" && status.lastError === "web UI files missing";
    });
    const doctor = expectExit(`${label}: tomo doctor`, await run(bin, ["doctor"], { env }), [1]);
    check(/✗ Install\s+missing from this install: dist\/web-assets\/index\.html/.test(doctor.stdout) && /✗ Web UI\s+This Tomo install has no web UI files/.test(doctor.stdout),
      `${label}: tomo doctor does not name the missing web UI:\n${doctor.stdout}`);
    log(`ok  ${label}: start succeeded; report, web-status.json, tomo start and tomo doctor say the web UI has no files`);
    await stopAndCheck(label, { bin, home, pid });
  } finally {
    renameSync(`${assets}-moved`, assets);
  }
}

// --- data directories older releases left ---

const OLD_JOB_ID = "smoke-old-job";
const OLD_NOTE = "A note an older Tomo queued for the owner's next turn.";
const OLD_INBOX_ID = JSON.stringify(["telegram", OWNER_TELEGRAM_ID, "42"]);

function oldCronJob() {
  return {
    id: OLD_JOB_ID, name: "Old weekly review", enabled: true, schedule: { kind: "every", everyMs: 7 * 24 * 3_600_000 },
    message: "weekly review", sessionKey: OWNER_KEY, deleteAfterRun: false, createdAt: 1, nextRunAt: 4_102_444_800_000,
    lastRunAt: null, lastStatus: null,
  };
}

/** The 0.14 to 0.16 inbox log (src/agent/durable-inbox.ts then): one message from the owner, received, started and answered. */
function writeOldInboxLog(dataDir) {
  const at = Date.now() - 60_000;
  const rec = {
    id: OLD_INBOX_ID, channel: "telegram",
    resolution: { sessionKey: OWNER_KEY, replyTarget: { channelName: "telegram", chatId: OWNER_TELEGRAM_ID }, identityName: "smoke" },
    message: { id: "42", chatId: OWNER_TELEGRAM_ID, senderId: OWNER_TELEGRAM_ID, senderName: "Smoke", text: "hello", timestamp: at - 1_000, isGroup: false },
    receivedAt: at,
  };
  const lines = [{ op: "recv", v: 1, rec }, { op: "start", id: rec.id, at: at + 10 }, { op: "done", id: rec.id, at: at + 5_000 }];
  writeFileSync(join(dataDir, "inbox.jsonl"), lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
}

/** Where a migrated file went: renamed `<name>.migrated-<ts>` beside it. */
function movedAside(path) {
  return !existsSync(path) && readdirSync(dirname(path)).some((name) => name.startsWith(`${basename(path)}.migrated-`));
}

async function checkMigrated(label, { bin, home, pkgDir, dataDir }) {
  const latest = await latestSchema(home, pkgDir);
  const after = await sqliteRead(home, join(dataDir, "tomo.db"), `return {
    version: db.prepare("PRAGMA user_version").get().user_version,
    notes: db.prepare("SELECT note FROM pending_notes WHERE session_key = ?").all(${JSON.stringify(OWNER_KEY)}).map((r) => r.note),
    jobs: db.prepare("SELECT id FROM cron_jobs").all().map((r) => r.id),
    inbox: db.prepare("SELECT id, status FROM inbox").all().map((r) => ({ id: r.id, status: r.status })),
  };`);
  check(after.version === latest, `${label}: database at version ${after.version} after the start, the package's latest is ${latest}`);
  check(after.notes.length === 1 && after.notes[0] === OLD_NOTE, `${label}: the old pending note is not in the database: ${JSON.stringify(after.notes)}`);
  check(after.jobs.length === 1 && after.jobs[0] === OLD_JOB_ID, `${label}: the old cron job is not in the database: ${JSON.stringify(after.jobs)}`);
  check(after.inbox.length === 1 && after.inbox[0].id === OLD_INBOX_ID && after.inbox[0].status === "done",
    `${label}: the old inbox log was not imported as one answered message: ${JSON.stringify(after.inbox)}`);
  check(movedAside(join(dataDir, "inbox.jsonl")), `${label}: inbox.jsonl was not moved aside as inbox.jsonl.migrated-<ts>`);
  expectExit(`${label}: tomo db check`, await run(bin, ["db", "check"], { env: cleanEnv(home) }));
  return latest;
}

/** Tomo 0.15: no database. Cron jobs, pending notes and the inbox in their files; the owner in the `identities` form; a retired key. */
async function dataDir015({ bin, pkgDir }) {
  const label = "0.15 data directory";
  const home = join(root, "v015", "home");
  const tomoHome = join(home, ".tomo");
  const dataDir = join(tomoHome, "data");
  mkdirSync(join(dataDir, "cron"), { recursive: true });
  mkdirSync(join(dataDir, "sessions"), { recursive: true });
  writeFileSync(join(dataDir, "cron", "jobs.json"), JSON.stringify({ version: 1, revision: 3, jobs: [oldCronJob()] }, null, 2));
  writeFileSync(join(dataDir, "sessions", "_pending_notes.json"), JSON.stringify({ version: 1, notes: { [OWNER_KEY]: [OLD_NOTE] } }, null, 2));
  writeOldInboxLog(dataDir);
  writeConfig(tomoHome, {
    identities: [{ name: "Smoke", channels: { telegram: OWNER_TELEGRAM_ID } }],
    maxTurns: 40,
    web: { enabled: true, port: await freePort() },
  });
  log(`ok  ${label}: cron jobs.json, _pending_notes.json, inbox.jsonl, identities config`);

  await startAndStop(label, { bin, home });

  const latest = await checkMigrated(label, { bin, home, pkgDir, dataDir });
  const placeholder = readJson(join(dataDir, "cron", "jobs.json"));
  check(typeof placeholder?.movedToDatabase === "string" && !("jobs" in placeholder), `${label}: the cron jobs file was not replaced by its placeholder`);
  check(movedAside(join(dataDir, "sessions", "_pending_notes.json")), `${label}: _pending_notes.json was not moved aside as _pending_notes.json.migrated-<ts>`);
  log(`ok  ${label}: database created at ${latest}, cron jobs, pending notes and inbox imported, their files replaced or moved aside`);
}

/** Tomo 0.16: the database at schema version 3 (cron jobs and pending notes in it), the inbox still in its file. */
async function dataDir016({ bin, pkgDir }) {
  const label = "0.16 data directory";
  const home = join(root, "v016", "home");
  const tomoHome = join(home, ".tomo");
  const dataDir = join(tomoHome, "data");
  mkdirSync(dataDir, { recursive: true });
  // Migrations are append-only and frozen (src/db/schema.ts): the first three
  // in the package build the same database 0.16 did.
  const before = await nodeJson(home, `
    const { openTomoDb } = await import(${JSON.stringify(pathToFileURL(join(pkgDir, "dist", "db", "index.js")).href)});
    const { TOMO_DB_MIGRATIONS } = await import(${JSON.stringify(pathToFileURL(join(pkgDir, "dist", "db", "schema.js")).href)});
    const db = openTomoDb(${JSON.stringify(join(dataDir, "tomo.db"))}, { migrations: TOMO_DB_MIGRATIONS.filter((m) => m.version <= 3) });
    db.run("INSERT INTO pending_notes (session_key, position, note) VALUES (?, ?, ?)", ${JSON.stringify(OWNER_KEY)}, 0, ${JSON.stringify(OLD_NOTE)});
    db.run("INSERT INTO cron_jobs (id, job) VALUES (?, ?)", ${JSON.stringify(OLD_JOB_ID)}, ${JSON.stringify(JSON.stringify(oldCronJob()))});
    console.log(JSON.stringify(db.schemaVersion()));
    db.close();
  `);
  check(before === 3, `${label}: the fixture database is at version ${before}, not 3`);
  writeOldInboxLog(dataDir);
  writeConfig(tomoHome, { owner: { name: "smoke", telegram: [OWNER_TELEGRAM_ID] }, web: { enabled: true, port: await freePort() } });
  log(`ok  ${label}: database at schema version 3 with a cron job and a pending note, inbox.jsonl`);

  await startAndStop(label, { bin, home });

  const latest = await checkMigrated(label, { bin, home, pkgDir, dataDir });
  log(`ok  ${label}: migrated 3 -> ${latest}, rows kept, inbox imported and moved aside`);
}

// --- cleanup ---

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Synchronous, so the overall timeout and a signal can run it too. Stops only processes that name this run's temp directory. */
function cleanup(waitMs) {
  for (const child of children) child.kill("SIGKILL");
  let ours = ourProcesses();
  if (ours.length > 0) {
    log(`cleanup: stopping ${ours.map((p) => p.pid).join(", ")}`);
    for (const { pid } of ours) { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } }
    const deadline = Date.now() + waitMs;
    while ((ours = ourProcesses()).length > 0 && Date.now() < deadline) sleepSync(100);
    for (const { pid } of ours) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  }
  if (keep) log(`kept ${root}`);
  else rmSync(root, { recursive: true, force: true });
}

function printDaemonLogs() {
  for (const tomoHome of tomoHomes) {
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
  cleanup(STOP_WAIT_MS);
  process.exit(1);
}, OVERALL_TIMEOUT_MS);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    process.stderr.write(`install-smoke: stopped by ${signal}\n`);
    printDaemonLogs();
    cleanup(SIGNAL_STOP_WAIT_MS);
    process.exit(1);
  });
}

let failed = false;
try {
  log(`temp directory ${root} (${fresh ? "--fresh: registry resolution" : "lockfile install"})`);
  writeStubs();
  const tarball = await buildAndPack();
  const installed = await install(tarball);
  checkPackageFiles(installed.pkgDir);
  checkImports(installed.pkgDir, installed.prefix);
  await freshHome(installed);
  await dataDir015(installed);
  await dataDir016(installed);
  await noWebUi(installed);
  log(`passed in ${((Date.now() - started) / 1000).toFixed(1)}s`);
} catch (err) {
  failed = true;
  process.stderr.write(`install-smoke: FAILED\n${err instanceof SmokeFailure ? err.message : err?.stack ?? err}\n`);
  printDaemonLogs();
} finally {
  clearTimeout(overall);
  cleanup(STOP_WAIT_MS);
}
process.exit(failed ? 1 : 0);
