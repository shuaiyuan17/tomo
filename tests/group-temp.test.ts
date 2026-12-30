import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { GateDecision } from "../src/runtime/tool-gate.js";
import type { GroupPolicyEntry } from "../src/permissions/policy-config.js";

// The temp directory of a group's own session (src/agent/group-temp.ts), RUN:
// the gate rewrites the command and it is executed under the real sandbox-exec
// (macOS only), in the machine's real temp directories, with the tools that
// use them. The real CLI's own files: tests/e2e/group-temp.e2e.ts.
//
// A test here waits on the sandboxed shell it starts, a call that blocks and
// has 60 s of its own: 0.06 to 0.8 s as a rule, and seconds when the machine
// is busy starting other processes. A test's limit is twice one shell's.
vi.setConfig({ testTimeout: 120_000 });

const fx = await vi.hoisted(async () => {
  const { realpathSync, mkdirSync, mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { OUTER_TMPDIR_ENV } = await import("./setup/run-temp-root.js");
  // As for the daemon: what asks macOS for the directory gets the same one.
  process.env.TMPDIR = process.env[OUTER_TMPDIR_ENV];
  const cache = join(process.cwd(), "node_modules", ".cache");
  mkdirSync(cache, { recursive: true });
  const root = realpathSync.native(mkdtempSync(join(cache, "tomo-group-temp-")));
  return { root, tomoHome: join(root, ".tomo"), ws: join(root, ".tomo", "workspace") };
});
vi.mock("../src/config.js", () => ({ config: { workspaceDir: fx.ws, tomoHome: fx.tomoHome, sessionsDir: join(fx.tomoHome, "data", "sessions"), plugins: [], mcpServers: {} } }));
vi.mock("../src/workspace/index.js", () => ({ MEMORY_DIR: join(fx.ws, "memory"), PRIVATE_MEMORY_DIR: join(fx.ws, "memory", "private"), HOME_SCENE_DIR: join(fx.ws, "home"), PRIVATE_MEMORY_SUBDIR: "private" }));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { assessGroupPermission, attachmentBarredFor, privateMemoryGate } = await import("../src/agent/private-memory-guard.js");
const { claudeToolCall } = await import("../src/agent/claude-tool-call.js");
const { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } = await import("../src/agent/bash-sandbox.js");
const { groupTempDir, sharedCliTempDirs } = await import("../src/agent/group-temp.js");
const { resolveGroupPolicy } = await import("../src/permissions/group-policy.js");
const { defaultTempDirs } = await import("../src/agent/group-fs-policy.js");
const { sandboxRunsHere } = await import("./helpers/sandbox-exec.js");

const runs = sandboxRunsHere(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
// Keys of this run alone: the directories are the machine's.
const GROUP = `telegram:-100555${process.pid}`;
const OTHER = `telegram:-100556${process.pid}`;
const DM = "dm:owner";
const own = groupTempDir(GROUP)!;
const theirs = groupTempDir(OTHER)!;
const TMP = process.platform === "darwin" ? "/private/tmp" : "/tmp";
const USER_TEMP = defaultTempDirs().at(-1)!;

const made: string[] = [own, theirs];
function put(path: string, body = "SECRET\n"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  return path;
}
let shared: { tmp: string; user: string; cli: string };
beforeEach(() => {
  for (const dir of [own, theirs]) mkdirSync(dir, { recursive: true });
  const tmp = mkdtempSync(join(TMP, "tomo-group-temp-test-"));
  const user = mkdtempSync(join(USER_TEMP, "tomo-group-temp-test-"));
  const cli = join(TMP, basename(sharedCliTempDirs()[0]!), `tomo-group-temp-test-${process.pid}`);
  made.push(tmp, user, cli);
  shared = { tmp: put(join(tmp, "out.log")), user: put(join(user, "out.log")), cli: put(join(cli, "session", "tasks", "b1.output")) };
  mkdirSync(fx.ws, { recursive: true });
});
const children: Array<() => void> = [];
afterEach(() => {
  for (const stop of children.splice(0)) stop();
  for (const path of made) rmSync(path, { recursive: true, force: true });
  made.length = 2;
});
afterAll(() => rmSync(fx.root, { recursive: true, force: true }));

type Turn = "own" | "summoned";
function gateOf(entry: GroupPolicyEntry = {}, turn: Turn = "own", group = GROUP) {
  const access = () => resolveGroupPolicy(group, { groupPolicies: { [group]: entry } }).barred;
  const gate = turn === "own" ? privateMemoryGate(group, () => "group-session", undefined, access)
    : privateMemoryGate(DM, () => "summoned-turn", undefined, access, () => group);
  return (tool: string, input: Record<string, unknown>) => gate(claudeToolCall(tool, input)) as GateDecision;
}
const tool = (name: string, path: string, entry?: GroupPolicyEntry, turn?: Turn) =>
  gateOf(entry, turn)(name, name === "Grep" ? { pattern: "x", path } : { file_path: path, content: "x" }).allow;
function command(script: string, entry?: GroupPolicyEntry, turn?: Turn): string {
  const decision = gateOf(entry, turn)("Bash", { command: script });
  if (!decision.allow) throw new Error(decision.reason);
  return (decision.rewrite as { command: string }).command;
}
function sh(script: string, entry?: GroupPolicyEntry, turn?: Turn) {
  const r = spawnSync("/bin/zsh", ["-c", command(script, entry, turn)], { cwd: fx.ws, encoding: "utf8", timeout: 60_000 });
  return { out: r.stdout, err: r.stderr, status: r.status };
}
const has = (name: string) => spawnSync("/usr/bin/which", [name]).status === 0;

describe("what other conversations leave in the shared temp directories", () => {
  it("the file tools and attachments of a group's own session do not reach it; its own directory they do", () => {
    for (const path of Object.values(shared)) {
      expect([tool("Read", path), tool("Write", path), tool("Grep", dirname(path))], path).toEqual([false, false, false]);
      expect(attachmentBarredFor(path, "group-session", GROUP, () => undefined, () => undefined), path).toBe(true);
      expect(assessGroupPermission(undefined, path, "read", GROUP, true).verdict, path).not.toBe("allowed");
    }
    const mine = put(join(own, "x.txt"));
    expect([tool("Read", mine), tool("Write", mine), tool("Grep", own)]).toEqual([true, true, true]);
    expect(attachmentBarredFor(mine, "group-session", GROUP, () => undefined, () => undefined)).toBe(false);
    expect(assessGroupPermission(undefined, mine, "read", GROUP, true).verdict).toBe("allowed");
    const another = put(join(theirs, "x.txt"));
    expect([tool("Read", another), tool("Write", another)]).toEqual([false, false]);
    // The refusal says where to go instead.
    const refused = gateOf()("Read", { file_path: shared.tmp });
    expect(refused.allow ? "" : refused.reason).toContain(own);
  });

  it.runIf(runs)("nor does its shell, nor what is made after the command began", async () => {
    for (const path of [...Object.values(shared), put(join(theirs, "x.txt"))]) {
      const r = sh(`cat '${path}'; cp '${path}' ./stolen; ls '${dirname(path)}'; echo x >> '${path}'; mv '${path}' "$TMPDIR/stolen"; ln '${path}' "$TMPDIR/hard"; echo ran`);
      expect(r.out, path).toBe("ran\n");
      expect(readFileSync(path, "utf8"), path).toBe("SECRET\n");
    }
    expect(sh(`ls /tmp /private/tmp '${USER_TEMP}' '${sharedCliTempDirs()[0]!}'; find /private/tmp '${USER_TEMP}' -maxdepth 1 -name '*.log' -exec cat {} +`).out).not.toMatch(/tomo-group-temp-test|SECRET|^-/m);
    // A session that starts later.
    const later = join(dirname(dirname(dirname(shared.cli))), `later-${process.pid}`);
    made.push(later);
    const child = spawn("/bin/zsh", ["-c", command(`for i in $(seq 200); do cat '${later}/tasks/b2.output' 2>/dev/null && break; sleep 0.02; [ -e go ] && break; done; echo over`)], { cwd: fx.ws });
    children.push(() => child.kill());
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    put(join(later, "tasks", "b2.output"));
    await new Promise((r) => setTimeout(r, 600));
    writeFileSync(join(fx.ws, "go"), "");
    await new Promise((r) => child.on("close", r));
    rmSync(join(fx.ws, "go"));
    expect(out).toBe("over\n");
  });

  it.runIf(runs)("a shared directory the owner lists is open, but for the CLI's part of it", () => {
    const entry: GroupPolicyEntry = { files: { read: ["/private/tmp"] } };
    expect(sh(`cat '${shared.tmp}'; cat '${shared.cli}'`, entry).out).toBe("SECRET\n");
    expect([tool("Read", shared.tmp, entry), tool("Read", shared.cli, entry)]).toEqual([true, false]);
  });

  it.runIf(runs)("and but for the other groups' directories, those made later included", () => {
    const entry: GroupPolicyEntry = { files: { read: [USER_TEMP], write: [USER_TEMP] } };
    const another = put(join(theirs, "claude-1", "tasks", "b.output"));
    const later = groupTempDir(`${OTHER}9`)!;
    made.push(later);
    const mine = put(join(own, "x.txt"), "MINE\n");
    const script = (path: string) => `cat '${path}'; ls '${dirname(path)}'; echo x >> '${path}'; mv '${theirs}' '${own}/moved'; ln '${path}' '${own}/hard'; mkdir '${later}/d'; echo ran`;
    expect(sh(`cat '${shared.user}' '${mine}'; ${script(another)}`, entry).out).toBe("SECRET\nMINE\nran\n");
    expect(readFileSync(another, "utf8")).toBe("SECRET\n");
    expect([shared.user, mine, another, join(later, "x")].map((path) => tool("Read", path, entry))).toEqual([true, true, false, false]);
    expect([shared.user, mine, another, join(later, "x")].map((path) => tool("Write", path, entry))).toEqual([true, true, false, false]);
    expect([own, theirs, USER_TEMP].map((path) => tool("Grep", path, entry))).toEqual([true, false, false]);
    // Moving the directory they lie in would take them out from under the rule. Not the real one, in case it works.
    const profile = command("true", entry);
    for (const dir of [USER_TEMP, dirname(USER_TEMP)]) expect(profile, dir).toContain(`(deny file-write* (literal "${dir}"))`);
    // Nor can the owner be asked for one.
    expect(assessGroupPermission(undefined, another, "read", GROUP, true).verdict).toBe("never");
  });

  it.runIf(runs)("summoned into the owner's session, whose command output is there, a group keeps the shared ones", () => {
    expect(sh(`cat '${shared.cli}' '${shared.tmp}' '${shared.user}'; f=$(mktemp) && rm "$f" && echo made`, {}, "summoned").out).toBe("SECRET\nSECRET\nSECRET\nmade\n");
    expect([tool("Read", shared.cli, {}, "summoned"), tool("Write", shared.tmp, {}, "summoned")]).toEqual([true, true]);
  });
});

describe("the directory itself", () => {
  it("is one per group, private to this user, and made again when the system cleared it", () => {
    expect(own).not.toBe(theirs);
    expect(dirname(own)).toBe(USER_TEMP);
    rmSync(own, { recursive: true });
    expect(tool("Read", join(own, "x"))).toBe(true);
    expect(existsSync(own)).toBe(true);
    // A socket's path may take 104 bytes, the CLI's is <dir>/cc-socks/<pid>.sock.
    expect(join(own, "cc-socks", "99999.sock").length).toBeLessThan(104);
  });

  it("a link in its place is not followed: the group then has none", () => {
    rmSync(own, { recursive: true });
    symlinkSync(dirname(shared.tmp), own);
    expect(groupTempDir(GROUP)).toBeNull();
    expect([tool("Read", join(own, "out.log")), tool("Read", shared.tmp)]).toEqual([false, false]);
    if (runs) expect(sh(`cat '${own}/out.log'; echo ran`).out).toBe("ran\n");
    rmSync(own);
  });
});

describe.runIf(runs)("the tools that use one", { timeout: 60_000 }, () => {
  // `diff` and `ed` cannot take away what they made in /tmp: this run's, by what is in them.
  const left = () => readdirSync("/private/tmp").filter((name) => /^(diff\.\w{8}|ed\.\w{6})$/.test(name));
  let before: string[] = [];
  beforeEach(() => { before = left(); });
  afterEach(() => {
    for (const name of left().filter((n) => !before.includes(n))) {
      const path = `/private/tmp/${name}`;
      try { if (/^[axy\n]{0,8}$/.test(readFileSync(path, "utf8"))) rmSync(path); } catch { /* somebody else's */ }
    }
  });
  const ok = (script: string, expected: string | RegExp) => {
    const r = sh(script);
    expect(`${r.status} ${r.out}`, `${script}\n${r.err}`).toMatch(typeof expected === "string" ? `0 ${expected}` : expected);
  };

  it("the directory the groups' lie in cannot be moved away by one that may write it", () => {
    const elsewhere = realpathSync.native(mkdtempSync(join(USER_TEMP, "tomo-group-temp-test-")));
    made.push(elsewhere);
    const real = process.env.TMPDIR;
    process.env.TMPDIR = join(elsewhere, "T");
    mkdirSync(process.env.TMPDIR);
    try {
      put(join(groupTempDir(OTHER)!, "b.output"));
      const entry: GroupPolicyEntry = { files: { write: [elsewhere] } };
      expect(sh(`mv '${elsewhere}/T' ./moved; mv '${elsewhere}/T' '${elsewhere}/moved'; cat ./moved/*/b.output '${elsewhere}'/moved/*/b.output; touch '${elsewhere}/T/fine' && echo ran`, entry).out).toBe("ran\n");
    } finally { process.env.TMPDIR = real; }
  });

  it("the shell: $TMPDIR, mktemp, here-documents, process substitution", () => {
    ok('echo x > "$TMPDIR/a" && cat "$TMPDIR/a"', "x\n");
    ok('f=$(mktemp) && echo x > "$f" && cat "$f" && d=$(mktemp -d -t probe) && touch "$d/y" && ls "$d"', "x\ny\n");
    // In the group's own folder, also for what asks macOS for the directory
    // rather than reading TMPDIR: Apple's own tools ignore the suffix on 27.3.1.
    const inOwn = (path: string) => `[ "$(realpath "$(dirname "${path}")")" = "$(realpath "$TMPDIR")" ] && echo in`;
    ok(`f=$(mktemp) && ${inOwn("$f")}; d=$(/usr/bin/mktemp -d -t probe) && ${inOwn("$d")}; ${inOwn("$(/usr/bin/getconf DARWIN_USER_TEMP_DIR)x")}`, "in\nin\nin\n");
    ok("cat <<X\nhere\nX\nbash -c 'cat <<Y\nthere\nY'\nsh -c 'cat <<Z\nsh\nZ'\ncat <<< str", "here\nthere\nsh\nstr\n");
    ok("cat =(echo a); diff <(echo a) <(echo a) && echo same; bash -c 'diff <(echo a) <(echo a) && echo same'", "a\nsame\nsame\n");
  });

  it("system tools that go to /tmp whatever the environment says", () => {
    ok("printf 'x\\n' > v && printf '1s/x/y/\\nw\\nq\\n' | ed -s v; cat v", "y\n");
    // Those names, and no other.
    const near = ["diff.123456789", "xdiff.12345678", "ed.1234567"].map((name) => `/private/tmp/${name}`);
    made.push(...near);
    expect(sh(`for f in ${near.join(" ")}; do echo x > $f; done; echo ran`).out).toBe("ran\n");
    expect(near.filter((path) => existsSync(path))).toEqual([]);
    // And what is in somebody's file of such a name stays there.
    const ordinary = ["/private/tmp/diff.original", "/private/tmp/ed.backup"].filter((path) => !existsSync(path)).map((path) => put(path));
    made.push(...ordinary);
    expect(ordinary.length).toBeGreaterThan(0);
    for (const path of ordinary) {
      expect(sh(`cat ${path}; echo x >> ${path}; echo x > ${path}; mv ${path} "$TMPDIR/got"; ln ${path} "$TMPDIR/got2"; echo ran`).out).toBe("ran\n");
      expect(readFileSync(path, "utf8")).toBe("SECRET\n");
    }
  });

  it("git: commits, a message from standard input, stash, clone, patch", () => {
    ok(`rm -rf g g2 && git init -q g && cd g && git config user.email a@example.com && git config user.name a && echo 1 > f && git add f && git commit -qm one && echo 2 > f && git commit -qa -F - <<M
two
M
echo 3 > f && git stash -q && git stash pop -q && git diff > ../p && git checkout -q f && git apply ../p && cat f && git log --oneline | wc -l && git clone -q . ../g2 2>/dev/null; ls ../g2`, /^0 3\n\s+2\nf\n$/);
    // Apple's git asks xcrun where the real one is; xcrun keeps what it found in the group's folder.
    ok('/usr/bin/git --version > /dev/null && ls "$TMPDIR"', /^0 (.*\n)*xcrun_db\n/);
  });

  it("the automounter's folder is closed: an Apple tool starting LaunchServices reads it, and would wait", () => {
    ok("ls /System/Volumes/Data/home > /dev/null 2>&1 || echo closed", "closed\n");
  });

  it.runIf(has("node"))("node and npm", () => {
    ok(`node -e 'const fs=require("fs"),os=require("os"),p=require("path");const d=fs.mkdtempSync(p.join(os.tmpdir(),"n-"));fs.writeFileSync(p.join(d,"a"),"x");console.log(fs.readFileSync(p.join(d,"a"),"utf8"))'`, "x\n");
    ok(`rm -rf n && mkdir n && cd n && export npm_config_cache=$PWD/.npm npm_config_update_notifier=false && npm init -y > /dev/null && mkdir dep && echo '{"name":"dep","version":"1.0.0"}' > dep/package.json && npm pack --silent ./dep && npm install --silent --no-bin-links ./dep-1.0.0.tgz && ls node_modules`, /dep\n$/);
  });

  it.runIf(has("python3"))("python", () => {
    ok(`python3 -c 'import tempfile,os
with tempfile.TemporaryDirectory() as d, tempfile.NamedTemporaryFile("w+") as f:
  f.write("x"); f.flush(); print(open(f.name).read(), os.path.isdir(d))'`, "x True\n");
  });

  it.runIf(has("clang"))("a compiler", () => ok("echo 'int main(){return 0;}' > t.c && clang t.c -o t.out && ./t.out && echo built", "built\n"));
});
