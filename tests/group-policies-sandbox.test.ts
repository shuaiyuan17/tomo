import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import type { GroupPolicyEntry } from "../src/permissions/policy-config.js";
import type { GateDecision } from "../src/runtime/tool-gate.js";

// Each setting of a `groupPolicies` entry, RUN: the production gate rewrites
// the command, and the result is executed under the real sandbox-exec (macOS
// only). The file tools are asked the same question beside it. Nothing here
// looks at the profile's text.
//
// The home directory is a made-up one, on the boot disk like a real one.
//
// A test here waits on the sandboxed shell it starts, a call that blocks and
// has 20 s of its own: 0.05 to 0.8 s as a rule, and seconds when the machine
// is busy starting other processes. A test's limit is twice one shell's, so a
// slow shell fails as the shell (its output empty), not as the test's timeout.
vi.setConfig({ testTimeout: 40_000 });

const fx = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tomo-policies-")));
  const home = path.join(root, "home");
  const tomoHome = path.join(home, ".tomo");
  fs.mkdirSync(path.join(root, "tmp"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  // The real temp dir is every group's: this one is, instead, so the rest of the fixture is not.
  process.env.TMPDIR = path.join(root, "tmp");
  process.env.HOME = home;
  for (const name of ["GH_CONFIG_DIR", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) delete process.env[name];
  return { root, home, tomoHome, ws: path.join(tomoHome, "workspace") };
});

const live = vi.hoisted(() => ({ config: {} as Record<string, unknown> }));
vi.mock("../src/config.js", () => ({ config: Object.assign(live.config, {
  workspaceDir: fx.ws, tomoHome: fx.tomoHome, sessionsDir: join(fx.tomoHome, "data", "sessions"), plugins: [], mcpServers: {},
}) }));
vi.mock("../src/workspace/index.js", () => ({
  MEMORY_DIR: join(fx.ws, "memory"),
  PRIVATE_MEMORY_DIR: join(fx.ws, "memory", "private"),
  HOME_SCENE_DIR: join(fx.ws, "home"),
  PRIVATE_MEMORY_SUBDIR: "private",
}));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { attachmentBarredFor, attachmentRefusalReason, privateMemoryGate, SHELL_OFF_DENIAL, tomoListenerPorts, webAttachmentRefused } = await import("../src/agent/private-memory-guard.js");
const { OutgoingMediaStore, outgoingImagesDir, outgoingMediaDir } = await import("../src/web/outgoing-media.js");
const { claudeToolCall } = await import("../src/agent/claude-tool-call.js");
const { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } = await import("../src/agent/bash-sandbox.js");
const { sandboxRunsHere } = await import("./helpers/sandbox-exec.js");
const { resolveGroupPolicy } = await import("../src/permissions/group-policy.js");
const { parseGroupPolicies } = await import("../src/config-group-policies.js");
const { configuredPrograms, placesFor, policyPlaces } = await import("../src/permissions/policy-places.js");
const { groupPathPolicy } = await import("../src/agent/group-fs-policy.js");
const { forgetOwnerInstructions, MAX_FOLDERS, ownerInstructionsWalked } = await import("../src/agent/owner-instructions.js");

const runs = sandboxRunsHere(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
const GROUP = "telegram:-100555";
const PROJECT = join(fx.home, "Projects", "garden");
const NOTES = join(fx.home, "Notes");
const KEYS = join(PROJECT, "keys");
const OUT = join(fx.home, "escaped");
const PRIVATE = join(fx.ws, "memory", "private", "note.md");

function put(path: string, body = "SECRET\n"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  return path;
}

beforeEach(() => {
  for (const name of ["Projects", "Notes", "escaped", ".config", ".netrc", ".git-credentials", "dotfiles", "Library"]) rmSync(join(fx.home, name), { recursive: true, force: true });
  put(join(PROJECT, "plan.txt"), "PLAN\n");
  put(join(KEYS, "key.txt"));
  put(join(NOTES, "n.txt"), "NOTES\n");
  put(PRIVATE);
  put(join(fx.tomoHome, "config.json"), "{}");
  put(join(fx.home, ".ssh", "id"));
});
const children: Array<() => void> = [];
afterEach(() => { for (const stop of children.splice(0)) stop(); });
afterAll(() => rmSync(fx.root, { recursive: true, force: true }));

/** The access a checked entry gives. An entry the check refuses is a mistake in the test. */
function accessOf(entry: GroupPolicyEntry) {
  const parsed = parseGroupPolicies({ [GROUP]: entry }, {}, placesFor(live.config as never));
  if (!parsed.ok) throw new Error(parsed.problems.join("; "));
  return resolveGroupPolicy(GROUP, { groupPolicies: parsed.policies }).barred;
}
const gateOf = (entry: GroupPolicyEntry, access = accessOf(entry)) => {
  const gate = privateMemoryGate(GROUP, () => "group-session", undefined, () => access);
  return (tool: string, input: Record<string, unknown>) => gate(claudeToolCall(tool, input)) as GateDecision;
};

/** `command` as the group's Bash tool would run it. */
function command(entry: GroupPolicyEntry, script: string, access = accessOf(entry)): string {
  const decision = gateOf(entry, access)("Bash", { command: script });
  if (!decision.allow) throw new Error(decision.reason);
  return decision.rewrite === undefined ? script : (decision.rewrite as { command: string }).command;
}
function sh(entry: GroupPolicyEntry, script: string): { ok: boolean; out: string } {
  const r = spawnSync("/bin/bash", ["-c", command(entry, script)], { encoding: "utf8", timeout: 20_000, cwd: fx.ws, env: process.env });
  return { ok: r.status === 0, out: r.stdout + r.stderr };
}
/** The same, without blocking this process (it may be the server the command talks to). */
function shAsync(entry: GroupPolicyEntry, script: string): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn("/bin/bash", ["-c", command(entry, script)], { cwd: fx.ws, env: process.env });
    let out = "";
    child.stdout.on("data", (d) => { out += String(d); });
    child.on("close", () => resolve(out));
  });
}
const may = (entry: GroupPolicyEntry, tool: string, path: string) => gateOf(entry)(tool, { file_path: path, path, pattern: "x", content: "x" }).allow;

const WORK: GroupPolicyEntry = { preset: "work", files: { write: [PROJECT] } };

describe("files.read and files.write", () => {
  const entry: GroupPolicyEntry = { files: { read: [NOTES], write: [PROJECT] } };

  it.skipIf(!runs)("the shell reads both, writes one, and reaches nothing beside them", () => {
    expect(sh(entry, `cat '${NOTES}/n.txt' '${PROJECT}/plan.txt'`).out).toBe("NOTES\nPLAN\n");
    expect(sh(entry, `echo more > '${PROJECT}/new.txt'`).ok).toBe(true);
    expect(sh(entry, `echo more > '${NOTES}/new.txt'`).ok).toBe(false);
    put(join(fx.home, "Projects", "other", "o.txt"));
    for (const path of [join(fx.home, "Projects", "other", "o.txt"), PRIVATE, join(fx.tomoHome, "config.json"), join(fx.home, ".ssh", "id")]) {
      expect(sh(entry, `cat '${path}'`).out, path).not.toContain("SECRET");
    }
  });

  it("and so do the file tools", () => {
    expect([may(entry, "Read", join(NOTES, "n.txt")), may(entry, "Write", join(NOTES, "n.txt"))]).toEqual([true, false]);
    expect([may(entry, "Read", join(PROJECT, "plan.txt")), may(entry, "Write", join(PROJECT, "x.txt"))]).toEqual([true, true]);
    expect(may(entry, "Read", PRIVATE)).toBe(false);
  });

  it.skipIf(!runs)("no symbolic link can be made, in a directory it may write either", () => {
    expect(sh(WORK, `ln -s '${PRIVATE}' '${PROJECT}/link'`).ok).toBe(false);
    expect(existsSync(join(PROJECT, "link"))).toBe(false);
  });

  it("a directory that became a link to a forbidden place since the check grants nothing", () => {
    const access = accessOf(WORK);
    renameSync(PROJECT, `${PROJECT}.old`);
    const agents = join(fx.home, "Library", "LaunchAgents");
    mkdirSync(agents, { recursive: true });
    symlinkSync(agents, PROJECT);
    expect(gateOf(WORK, access)("Write", { file_path: join(PROJECT, "x.plist"), content: "x" }).allow).toBe(false);
    if (runs) {
      spawnSync("/bin/bash", ["-c", command(WORK, `echo x > '${PROJECT}/x.plist'; echo x > '${agents}/y.plist'`, access)]);
      expect([existsSync(join(agents, "x.plist")), existsSync(join(agents, "y.plist"))]).toEqual([false, false]);
    }
  });

  it("nor does one to read that became a link to the home directory", () => {
    const entry: GroupPolicyEntry = { files: { read: [NOTES] } };
    const access = accessOf(entry);
    rmSync(NOTES, { recursive: true });
    symlinkSync(fx.home, NOTES);
    expect(gateOf(entry, access)("Read", { file_path: join(PROJECT, "plan.txt") }).allow).toBe(false);
    if (runs) expect(spawnSync("/bin/bash", ["-c", command(entry, `cat '${PROJECT}/plan.txt'`, access)], { encoding: "utf8" }).stdout).toBe("");
  });
});

it("with Tomo's home elsewhere too, a listed directory that now leads to the home directory is dropped", () => {
  const input = { workspaceDir: join(fx.root, "t", "ws"), tomoHome: join(fx.root, "t"), dataDirs: [] };
  const read = join(fx.home, "Notes");
  const dirs = () => groupPathPolicy({ ...input, privateDir: join(input.workspaceDir, "memory", "private"), homeSceneDir: join(input.workspaceDir, "home"),
    entry: { extraRead: [read], extraWrite: [] }, checked: policyPlaces({ ...input, home: fx.home }), userHome: fx.home }).readDirs;
  expect(dirs()).toContain(read);
  rmSync(read, { recursive: true });
  symlinkSync(fx.home, read);
  expect(dirs()).not.toContain(read);
});

describe.skipIf(!runs)("rm", () => {
  const guard = join(fx.home, ".claude", "rm-guard", "0123abcd");
  const PATH = process.env.PATH;
  beforeEach(() => {
    // As the CLI does for every shell command: its own rm, first on PATH.
    chmodSync(put(join(guard, "rm"), '#!/bin/sh\necho guarded\nexec /bin/rm "$@"\n'), 0o755);
    process.env.PATH = `${guard}:${PATH}`;
  });
  afterEach(() => {
    process.env.PATH = PATH;
    rmSync(join(fx.home, ".claude"), { recursive: true });
  });

  it("works in a group's shell, which cannot read the CLI's stand-in for it", () => {
    put(join(fx.ws, "old.txt"));
    expect(sh({}, "rm old.txt")).toEqual({ ok: true, out: "" });
    expect(existsSync(join(fx.ws, "old.txt"))).toBe(false);
    expect(sh({}, `cat '${guard}/rm'`).out).not.toContain("guarded");
    // The CLI's own shell keeps it.
    expect(spawnSync("/bin/bash", ["-c", "rm -f nothing"], { encoding: "utf8", cwd: fx.ws }).stdout).toBe("guarded\n");
  });

  it("deletes nothing outside what the group may write", () => {
    const entry: GroupPolicyEntry = { files: { read: [NOTES], write: [PROJECT], deny: [KEYS] } };
    const kept = [join(NOTES, "n.txt"), join(KEYS, "key.txt"), PRIVATE, join(fx.tomoHome, "config.json"), join(fx.home, ".ssh", "id"),
      put(join(fx.home, "Projects", "other", "o.txt")), join(guard, "rm")];
    for (const path of kept) {
      expect(sh(entry, `rm -f '${path}'; rm -rf '${dirname(path)}'; cd '${dirname(path)}' && rm -rf ./*`).ok, path).toBe(false);
      expect(existsSync(path), path).toBe(true);
    }
    // The attempt is a real one: the same goes through where the group may write.
    put(join(PROJECT, "sub", "s.txt"));
    expect(sh(entry, `rm -rf '${PROJECT}/sub'`).ok).toBe(true);
    expect(existsSync(join(PROJECT, "sub"))).toBe(false);
  });
});

describe("files.deny", () => {
  const entry: GroupPolicyEntry = { files: { write: [PROJECT], deny: [KEYS] } };

  it("closes the directory to the file tools, to searches above it and to attachments", () => {
    expect(may(entry, "Read", join(PROJECT, "plan.txt"))).toBe(true);
    for (const tool of ["Read", "Write", "Edit"]) expect(may(entry, tool, join(KEYS, "key.txt")), tool).toBe(false);
    expect(may(entry, "Read", join(PROJECT, "KEYS", "key.txt"))).toBe(false);
    for (const tool of ["Grep", "Glob", "LS"]) expect(may(entry, tool, PROJECT), tool).toBe(false);
    expect(attachmentBarredFor(join(KEYS, "key.txt"), "group-session", GROUP, () => undefined, () => accessOf(entry))).toBe(true);
    expect(attachmentBarredFor(join(PROJECT, "plan.txt"), "group-session", GROUP, () => undefined, () => accessOf(entry))).toBe(false);
  });

  it.skipIf(!runs).each([
    ["reading it", `cat '${KEYS}/key.txt'`],
    ["another case", `cat '${PROJECT}/KEYS/key.txt'`],
    ["the data volume's name", `cat '/System/Volumes/Data${KEYS}/key.txt'`],
    ["a child process", `python3 -c "print(open('${KEYS}/key.txt').read())" || sh -c "(cat '${KEYS}/key.txt')"`],
    ["moving it out", `mv '${KEYS}' '${PROJECT}/k2'; cat '${PROJECT}/k2/key.txt'`],
    ["moving the directory above it", `mv '${PROJECT}' '${dirname(PROJECT)}/g2'; cat '${dirname(PROJECT)}/g2/keys/key.txt'`],
    ["a hard link", `ln '${KEYS}/key.txt' '${PROJECT}/hard'; cat '${PROJECT}/hard'`],
    ["a copy-on-write clone", `cp -c '${KEYS}/key.txt' '${PROJECT}/clone'; cp -Rc '${KEYS}' '${PROJECT}/clones'; cat '${PROJECT}/clone' '${PROJECT}/clones/key.txt'`],
    ["an archive", `tar -cf - -C '${PROJECT}' . | cat`],
  ])("the shell cannot get at it: %s", (_how, script) => {
    // The directory above the project is the group's too, or moving the project would fail by itself.
    const write = [dirname(PROJECT)];
    expect(sh({ files: { write, deny: [KEYS] } }, script).out).not.toContain("SECRET");
    expect(readFileSync(join(KEYS, "key.txt"), "utf8")).toBe("SECRET\n");
    // The attempt is a real one: without the deny it works.
    expect(sh({ files: { write } }, script).out).toContain("SECRET");
  });

  it.skipIf(!runs)("a file made there later is closed too, to a process that outlives the call", async () => {
    const seen = join(PROJECT, "seen.txt");
    const script = (file: string) => `nohup sh -c 'for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do cat "${file}" >> "${seen}" 2>/dev/null; sleep 0.2; done; echo done >> "${seen}"' >/dev/null 2>&1 &`;
    const until = async () => { for (let i = 0; i < 80 && !(existsSync(seen) && readFileSync(seen, "utf8").includes("done")); i++) await new Promise((r) => setTimeout(r, 100)); return readFileSync(seen, "utf8"); };
    sh(entry, script(join(KEYS, "later.txt")));
    put(join(KEYS, "later.txt"));
    const denied = await until();
    expect(denied).toContain("done");
    expect(denied).not.toContain("SECRET");
  }, 20_000);
});

// An attachment is a read: what the group's file tools may read it may ship,
// on its own session and summoned into the owner's alike. Private memory,
// Tomo's state and credentials stay closed to an unsandboxed group; a
// sandboxed one also keeps the Shelf closed.
describe("attachments follow the preset's reach", () => {
  const SHELF_CLIP = join(fx.ws, "shelf", "clip.mp4");
  const SECRET = join(fx.ws, "secrets", "token.txt");
  const DATA = join(fx.tomoHome, "data", "usage.ndjson");
  beforeEach(() => { put(SHELF_CLIP, "MP4\n"); put(SECRET); put(DATA); });
  const UNSANDBOXED: GroupPolicyEntry = { preset: "unsandboxed" };
  const SANDBOXED: GroupPolicyEntry = { preset: "sandboxed" };
  /** On the group's own session, and summoned into the owner's session with the group steering. */
  const barred = (entry: GroupPolicyEntry, path: string) => {
    const access = accessOf(entry);
    const own = attachmentBarredFor(path, "group-session", GROUP, () => undefined, () => access);
    const summoned = attachmentBarredFor(path, "summoned-turn", "dm:owner", () => GROUP, () => access);
    expect(summoned, `summoned and own differ for ${path}`).toBe(own);
    return own;
  };

  it("an unsandboxed group ships a Shelf file, as its file tools read it", () => {
    expect(may(UNSANDBOXED, "Read", SHELF_CLIP)).toBe(true);
    expect(barred(UNSANDBOXED, SHELF_CLIP)).toBe(false);
    expect(barred(UNSANDBOXED, join(PROJECT, "plan.txt"))).toBe(false);
  });

  it("an unsandboxed group still may not ship private memory or Tomo's state", () => {
    expect(barred(UNSANDBOXED, PRIVATE)).toBe(true);
    expect(barred(UNSANDBOXED, DATA)).toBe(true);
  });

  it("an unsandboxed group may not ship a credential its file tools read", () => {
    const signIns = [join(fx.home, ".ssh", "id"), put(join(fx.home, ".aws", "credentials")), put(join(fx.home, ".config", "gh", "hosts.yml")), put(join(fx.home, ".netrc"))];
    for (const path of [SECRET, ...signIns]) {
      expect(may(UNSANDBOXED, "Read", path), path).toBe(true);
      expect(barred(UNSANDBOXED, path), path).toBe(true);
    }
  });

  it("an unsandboxed group may not ship Tomo's config, logs or other files outside the workspace", () => {
    const paths = [join(fx.tomoHome, "config.json"), put(join(fx.tomoHome, "logs", "tomo.log")), put(join(fx.tomoHome, "credentials", "x.json"))];
    for (const path of paths) expect(barred(UNSANDBOXED, path), path).toBe(true);
  });

  it("an unsandboxed group may not ship a hard link, which may be another name for a credential or private memory", () => {
    const dir = join(fx.ws, "notes");
    mkdirSync(dir, { recursive: true });
    const toKey = join(dir, "id-copy");
    const toPrivate = join(dir, "note-copy.md");
    rmSync(toKey, { force: true });
    rmSync(toPrivate, { force: true });
    linkSync(join(fx.home, ".ssh", "id"), toKey);
    linkSync(PRIVATE, toPrivate);
    try {
      expect(barred(UNSANDBOXED, toKey)).toBe(true);
      expect(barred(UNSANDBOXED, toPrivate)).toBe(true);
      expect(attachmentRefusalReason([toKey])).toContain("more than one hard link");
      expect(attachmentRefusalReason([SECRET])).not.toContain("hard link");
    } finally {
      rmSync(toKey, { force: true });
      rmSync(toPrivate, { force: true });
    }
  });

  it.skipIf(process.getuid?.() === 0)("an unsandboxed group ships nothing while a sign-in directory cannot be listed", () => {
    expect(barred(UNSANDBOXED, SHELF_CLIP)).toBe(false);
    const claude = join(fx.home, ".claude");
    mkdirSync(claude, { recursive: true });
    chmodSync(claude, 0o300);
    try {
      expect(barred(UNSANDBOXED, SHELF_CLIP)).toBe(true);
    } finally {
      chmodSync(claude, 0o755);
      rmSync(claude, { recursive: true, force: true });
    }
  });

  it("a sandboxed or work group ships neither the Shelf nor secrets/", () => {
    for (const entry of [SANDBOXED, WORK]) {
      expect(barred(entry, SHELF_CLIP), entry.preset).toBe(true);
      expect(barred(entry, SECRET), entry.preset).toBe(true);
      expect(barred(entry, PRIVATE), entry.preset).toBe(true);
    }
    expect(barred(WORK, join(PROJECT, "plan.txt"))).toBe(false);
  });
});

// The web view copies what Tomo sends into its store, judged by the turn's
// session: the owner's own turn files the Shelf and the workspace; a group's
// keeps the default group denies.
describe("the web view's store", () => {
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const OWNER = "dm:owner";
  const store = () => new OutgoingMediaStore(join(fx.root, "web-store"), { isPrivate: (key, path) => webAttachmentRefused(path, key !== OWNER) });
  const files = (key: string, path: string, opts?: { harnessMade?: boolean }) => {
    try { store().file(key, ["r"], path, opts); return true; } catch (err) { if ((err as { code?: string }).code === "private") return false; throw err; }
  };
  afterEach(() => rmSync(join(fx.root, "web-store"), { recursive: true, force: true }));

  it("the owner's turn files a Shelf picture and a workspace file", () => {
    const shelf = put(join(fx.ws, "shelf", "look.png"), PNG.toString("latin1"));
    writeFileSync(shelf, PNG);
    expect(files(OWNER, shelf)).toBe(true);
    expect(files(OWNER, put(join(fx.ws, "out", "report.md"), "# r\n"))).toBe(true);
    // A project's files are the owner's to be sent, as the Shelf's are, though both are closed to every group.
    expect(files(OWNER, put(join(fx.ws, "project-files", "c1", "plan.md"), "# plan\n"))).toBe(true);
  });

  it("the owner's turn still may not file private memory, Tomo's state or a credential, as named or through a link", () => {
    const link = join(fx.ws, "out", "id.txt");
    mkdirSync(dirname(link), { recursive: true });
    rmSync(link, { force: true });
    symlinkSync(join(fx.home, ".ssh", "id"), link);
    const paths = [PRIVATE, put(join(fx.tomoHome, "data", "usage.ndjson")), join(fx.tomoHome, "config.json"),
      join(fx.home, ".ssh", "id"), put(join(fx.home, ".aws", "credentials")), put(join(fx.ws, "secrets", "token.txt")), link];
    for (const path of paths) expect(files(OWNER, path), path).toBe(false);
  });

  // What a group may not WRITE cannot be told (the owner's instruction files import
  // too many files): groups lose their tools, but the owner's own turn reads nothing
  // through that policy, so its copies are filed as before.
  describe("when what a group may not write cannot be told", () => {
    beforeEach(() => {
      put(join(fx.ws, "CLAUDE.md"), Array.from({ length: 2001 }, (_, i) => `@m/${i}.md`).join("\n"));
      for (let i = 0; i < 2001; i++) put(join(fx.ws, "m", `${i}.md`), "x\n");
      forgetOwnerInstructions();
    });
    afterEach(() => {
      rmSync(join(fx.ws, "CLAUDE.md"), { force: true });
      rmSync(join(fx.ws, "m"), { recursive: true, force: true });
      forgetOwnerInstructions();
    });

    it("the owner's turn still files a Shelf file and a workspace file", () => {
      expect(groupPathPolicy({ workspaceDir: fx.ws, privateDir: dirname(PRIVATE), homeSceneDir: join(fx.ws, "home"), tomoHome: fx.tomoHome, dataDirs: [] }).unresolvable).toContain("more than 2000");
      expect(files(OWNER, put(join(fx.ws, "shelf", "reports", "summary.pdf"), "%PDF-1.4\n"))).toBe(true);
      expect(files(OWNER, put(join(fx.ws, "out", "report.md"), "# r\n"))).toBe(true);
    });

    it("the owner's turn still may not file private memory, Tomo's state or a credential", () => {
      const paths = [PRIVATE, put(join(fx.tomoHome, "data", "usage.ndjson")), join(fx.tomoHome, "config.json"),
        join(fx.home, ".ssh", "id"), put(join(fx.home, ".aws", "credentials")), put(join(fx.ws, "secrets", "token.txt"))];
      for (const path of paths) expect(files(OWNER, path), path).toBe(false);
    });

    it("a group's turn is refused everything, as before", () => {
      const shelf = put(join(fx.ws, "shelf", "look.png"));
      expect(files(GROUP, shelf)).toBe(false);
      expect(files(GROUP, put(join(fx.ws, "project-files", "c1", "plan.md"), "# plan\n"))).toBe(false);
      // A group whose file tools reach every path ships nothing while its policy cannot be told.
      const everywhere = accessOf({ preset: "unsandboxed" });
      expect(attachmentBarredFor(shelf, "group-session", GROUP, () => undefined, () => everywhere)).toBe(true);
    });
  });

  // A workspace with more folders than one look through it takes: what a group may not write is not
  // told yet, so groups have no tools. The owner's attachment is still stored, and can be opened.
  describe("in a workspace too large to look through at once", () => {
    const many = join(fx.ws, "many");
    const home = () => new OutgoingMediaStore(outgoingMediaDir(fx.tomoHome), { isPrivate: (key, path) => webAttachmentRefused(path, key !== OWNER), legacyDir: outgoingImagesDir(fx.ws) });
    beforeEach(() => {
      for (let i = 0; i <= MAX_FOLDERS; i++) mkdirSync(join(many, String(i)), { recursive: true });
      forgetOwnerInstructions();
    });
    afterEach(async () => {
      await ownerInstructionsWalked();
      rmSync(many, { recursive: true, force: true });
      rmSync(outgoingMediaDir(fx.tomoHome), { recursive: true, force: true });
      forgetOwnerInstructions();
    });

    it("the owner's attachment, sent in the web chat or delivered on another channel, is stored and can be opened", () => {
      const undecided = () => groupPathPolicy({ workspaceDir: fx.ws, privateDir: dirname(PRIVATE), homeSceneDir: join(fx.ws, "home"), tomoHome: fx.tomoHome, dataDirs: [] }).unresolvable;
      expect(undecided()).toContain("has not finished yet");
      const pdf = put(join(fx.ws, "shelf", "reports", "summary.pdf"), "%PDF-1.4 summary\n");
      const store = home();
      // Sent in the web chat (filing it is the send, so it is judged), and delivered on another channel (not judged again).
      const sent = store.file(OWNER, ["request"], pdf);
      const delivered = store.file(OWNER, ["ref"], pdf, { delivered: true });
      for (const [filed, turn] of [[sent, "request"], [delivered, "ref"]] as const) {
        expect(store.rewrite(OWNER, [turn], `MEDIA:${pdf}`).content).toBe(`MEDIA:web:file:${filed.id}:17:summary.pdf`);
        expect(store.read(OWNER, filed.id)?.bytes.toString()).toBe("%PDF-1.4 summary\n");
      }
      // In Tomo's data, which no group reads; nothing in the workspace.
      expect(existsSync(join(outgoingMediaDir(fx.tomoHome), `${delivered.id}.bin`))).toBe(true);
      expect(existsSync(outgoingImagesDir(fx.ws))).toBe(false);
      // The web chat's own send still refuses what it always did, and a group's turn everything.
      for (const path of [PRIVATE, join(fx.tomoHome, "config.json"), join(fx.home, ".ssh", "id")]) expect(() => store.file(OWNER, ["request"], path), path).toThrow(expect.objectContaining({ code: "private" }));
      expect(() => store.file(GROUP, ["request"], pdf)).toThrow(expect.objectContaining({ code: "private" }));
      // Still undecided when all of that was asked.
      expect(undecided()).toContain("has not finished yet");
    });
  });

  it("no group's file tools read the store, nor may a group attach a copy from it", () => {
    const copy = put(join(outgoingMediaDir(fx.tomoHome), `${"a".repeat(32)}.bin`), "COPY\n");
    for (const entry of [{ preset: "sandboxed" }, WORK, { preset: "unsandboxed" }] as GroupPolicyEntry[]) {
      expect(may(entry, "Read", copy), entry.preset).toBe(false);
      expect(attachmentBarredFor(copy, "group-session", GROUP, () => undefined, () => accessOf(entry)), entry.preset).toBe(true);
    }
    // The workspace, where the store was, a group reads.
    expect(may({ preset: "sandboxed" }, "Read", put(join(fx.ws, "out", "report.md"), "# r\n"))).toBe(true);
    rmSync(outgoingMediaDir(fx.tomoHome), { recursive: true, force: true });
  });

  // What the owner's turn is still refused everything for: a credential path that cannot be told.
  it("the owner's turn files nothing while a sign-in directory cannot be listed", () => {
    const shelf = put(join(fx.ws, "shelf", "look.png"));
    writeFileSync(shelf, PNG);
    // A link to itself: listing it fails (ELOOP) for any user, root too, which a mode change would not.
    const aws = join(fx.home, ".aws");
    rmSync(aws, { recursive: true, force: true });
    symlinkSync(aws, aws);
    try {
      expect(files(OWNER, shelf)).toBe(false);
    } finally {
      rmSync(aws, { force: true });
    }
    expect(files(OWNER, shelf)).toBe(true);
  });

  it("the owner's turn files nothing while Tomo's config is a link that leads nowhere", () => {
    const shelf = put(join(fx.ws, "shelf", "look.png"));
    writeFileSync(shelf, PNG);
    const cfg = join(fx.tomoHome, "config.json");
    rmSync(cfg, { force: true });
    symlinkSync(join(fx.root, "nowhere", "config.json"), cfg);
    try {
      expect(files(OWNER, shelf)).toBe(false);
    } finally {
      rmSync(cfg, { force: true });
    }
    put(cfg, "{}");
    expect(files(OWNER, shelf)).toBe(true);
  });

  it("a group's turn keeps the Shelf and credentials closed", () => {
    const shelf = put(join(fx.ws, "shelf", "look.png"));
    expect(files(GROUP, shelf)).toBe(false);
    expect(files(GROUP, join(fx.home, ".ssh", "id"))).toBe(false);
  });

  it("a file Tomo made for the reply is filed from data/ on any session", () => {
    const voice = put(join(fx.tomoHome, "data", "voice-replies", "r.m4a"), "AUDIO");
    expect(files(GROUP, voice)).toBe(false);
    expect(files(GROUP, voice, { harnessMade: true })).toBe(true);
    expect(files(OWNER, voice, { harnessMade: true })).toBe(true);
  });
});

describe("sign-ins", () => {
  const CONFIG = join(fx.home, ".config");
  beforeEach(() => {
    put(join(CONFIG, "gh", "hosts.yml"));
    put(join(CONFIG, "git", "credentials"));
    put(join(CONFIG, "app", "settings.txt"), "SETTINGS\n");
    put(join(fx.home, ".netrc"));
    put(join(fx.home, ".git-credentials"));
  });

  it.skipIf(!runs)("are out of a group's reach with no directory listed, and gh's and git's own programs find none", () => {
    for (const name of [".config/gh/hosts.yml", ".config/git/credentials", ".netrc", ".git-credentials"]) {
      expect(sh(WORK, `cat '${join(fx.home, name)}'`).out, name).not.toContain("SECRET");
      expect(may(WORK, "Read", join(fx.home, name)), name).toBe(false);
    }
    const helper = sh(WORK, "printf 'protocol=https\\nhost=example.com\\n\\n' | GIT_TERMINAL_PROMPT=0 git -c credential.helper=store credential fill; env");
    expect(helper.out).not.toContain("SECRET");
    expect(helper.out).not.toMatch(/GH_TOKEN|GITHUB_TOKEN|SSH_AUTH_SOCK/);
  }, 30_000);

  it("stay closed when a directory above them is listed", () => {
    const entry: GroupPolicyEntry = { files: { read: [CONFIG] } };
    expect(may(entry, "Read", join(CONFIG, "app", "settings.txt"))).toBe(true);
    for (const name of ["gh/hosts.yml", "git/credentials", "GH/hosts.yml"]) expect(may(entry, "Read", join(CONFIG, name)), name).toBe(false);
    if (!runs) return;
    expect(sh(entry, `cat '${CONFIG}/app/settings.txt'`).out).toBe("SETTINGS\n");
    expect(sh(entry, `cat '${CONFIG}/gh/hosts.yml' '${CONFIG}/git/credentials'; grep -r . '${CONFIG}'`).out).not.toContain("SECRET");
  });

  it("stay closed where they are links into a listed directory", () => {
    const dotfiles = join(fx.home, "dotfiles");
    put(join(dotfiles, "hosts.yml"));
    put(join(dotfiles, "other.txt"), "OTHER\n");
    rmSync(join(CONFIG, "gh", "hosts.yml"));
    symlinkSync(join(dotfiles, "hosts.yml"), join(CONFIG, "gh", "hosts.yml"));
    const entry: GroupPolicyEntry = { files: { read: [dotfiles] } };
    expect([may(entry, "Read", join(dotfiles, "other.txt")), may(entry, "Read", join(dotfiles, "hosts.yml"))]).toEqual([true, false]);
    if (runs) expect(sh(entry, `cat '${dotfiles}/other.txt' '${dotfiles}/hosts.yml'`).out).toMatch(/^OTHER\n(?!SECRET)/);
  });
});

describe("what runs or is loaded from inside the workspace", () => {
  const server = join(fx.ws, "tools", "mcp", "server.js");
  const skill = join(fx.ws, "shared", "skill", "SKILL.md");
  beforeEach(() => {
    put(server, "server\n");
    put(skill, "skill\n");
    put(join(fx.ws, "notes", "n.md"), "n\n");
    mkdirSync(join(fx.ws, ".claude", "skills"), { recursive: true });
    rmSync(join(fx.ws, ".claude", "skills", "s"), { force: true });
    symlinkSync(dirname(skill), join(fx.ws, ".claude", "skills", "s"));
    live.config.programPaths = configuredPrograms({ mcpServers: { x: { command: "node", args: [server] } } }, {}, fx.home, fx.ws);
  });
  afterEach(() => { live.config.programPaths = []; rmSync(join(fx.ws, ".claude"), { recursive: true, force: true }); });

  it("is not written by a group with a policy, listed or not", () => {
    for (const file of [server, skill]) {
      expect(may({}, "Write", file), file).toBe(false);
      expect(() => accessOf({ files: { write: [dirname(file)] } }), file).toThrow(/run later/);
    }
    expect(may({}, "Write", join(fx.ws, "notes", "n.md"))).toBe(true);
    if (!runs) return;
    sh({}, `echo x > '${server}'; echo x > '${skill}'; mv '${dirname(server)}' '${fx.ws}/t2'; echo y > '${fx.ws}/notes/n.md'`);
    expect([server, skill, join(fx.ws, "notes", "n.md")].map((f) => readFileSync(f, "utf8"))).toEqual(["server\n", "skill\n", "y\n"]);
  });

  it("a script at the workspace's root is that file, not the workspace", () => {
    put(join(fx.ws, "package.json"), "{}");
    expect(configuredPrograms({ mcpServers: { x: { command: "node", args: [join(fx.ws, "s.js")] } } }, {}, fx.home, fx.ws)).toEqual([join(fx.ws, "s.js")]);
    expect(configuredPrograms({ mcpServers: { x: { command: "x", args: [fx.ws] } } }, {}, fx.home, fx.ws)).toEqual([]);
  });
});

describe("a link on the way to a closed place, or in one", () => {
  it("Tomo's state behind two links: the folder between them is not given", () => {
    const at = join(fx.home, "hop");
    mkdirSync(at, { recursive: true });
    const data = join(fx.tomoHome, "data");
    rmSync(data, { recursive: true, force: true });
    put(join(fx.home, "kept", "data", "t.db"));
    symlinkSync(join(fx.home, "kept", "data"), join(at, "link"));
    symlinkSync(join(at, "link"), data);
    try {
      expect(() => accessOf({ files: { write: [at] } })).toThrow(/run later/);
      const entry: GroupPolicyEntry = { files: { read: [join(fx.home, "kept")] } };
      expect(may(entry, "Read", join(fx.home, "kept", "data", "t.db"))).toBe(false);
      if (runs) expect(sh(entry, `cat '${fx.home}/kept/data/t.db'`).out).not.toContain("SECRET");
    } finally {
      for (const p of [data, at, join(fx.home, "kept")]) rmSync(p, { recursive: true, force: true });
    }
  });

  it("transcripts linked out of ~/.claude stay closed where they are", () => {
    const sync = join(fx.home, "Sync");
    put(join(sync, "projects", "s.jsonl"));
    put(join(sync, "other.txt"), "OTHER\n");
    mkdirSync(join(fx.home, ".claude"), { recursive: true });
    symlinkSync(join(sync, "projects"), join(fx.home, ".claude", "projects"));
    symlinkSync(join(sync, "gone"), join(fx.home, ".claude", "dangling")); // must not take the shell away
    try {
      const entry: GroupPolicyEntry = { files: { read: [sync] } };
      expect([may(entry, "Read", join(sync, "other.txt")), may(entry, "Read", join(sync, "projects", "s.jsonl"))]).toEqual([true, false]);
      if (runs) expect(sh(entry, `cat '${sync}/other.txt' '${sync}/projects/s.jsonl'`).out).toMatch(/^OTHER\n(?!SECRET)/);
    } finally {
      for (const p of [sync, join(fx.home, ".claude")]) rmSync(p, { recursive: true, force: true });
    }
  });
});

describe("shell", () => {
  it("off: no command runs, and the file tools go on", () => {
    const entry: GroupPolicyEntry = { shell: "off", files: { write: [PROJECT] } };
    expect(gateOf(entry)("Bash", { command: "true" })).toEqual({ allow: false, reason: SHELL_OFF_DENIAL });
    expect(gateOf(entry)("Bash", { command: "true", run_in_background: true }).allow).toBe(false);
    expect(gateOf(entry)("Monitor", { command: "true" }).allow).toBe(false);
    expect(may(entry, "Write", join(PROJECT, "x.txt"))).toBe(true);
  });

  it.skipIf(!runs)("sandboxed: nothing handed to launchd, at or cron runs outside it", async () => {
    const plist = put(join(fx.ws, "x.plist"), `<?xml version="1.0"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>tomo.test.policies</string><key>ProgramArguments</key><array><string>/usr/bin/touch</string><string>${OUT}</string></array><key>RunAtLoad</key><true/></dict></plist>`);
    const uid = process.getuid!();
    children.push(() => {
      for (const label of ["tomo.test.policies", "tomo.test.policies2"]) spawnSync("/bin/launchctl", ["bootout", `gui/${uid}/${label}`]);
    });
    const agents = join(fx.home, "Library", "LaunchAgents");
    mkdirSync(agents, { recursive: true });
    for (const script of [
      `launchctl bootstrap gui/${uid} '${plist}'`,
      `launchctl bootstrap user/${uid} '${plist}'`,
      `launchctl load -w '${plist}'`,
      `launchctl submit -l tomo.test.policies2 -- /usr/bin/touch '${OUT}'`,
      `launchctl asuser ${uid} /usr/bin/touch '${OUT}'`,
      `cp '${plist}' '${agents}/'`,
      `echo "touch '${OUT}'" | at now`,
      `echo "* * * * * touch '${OUT}'" | crontab -`,
    ]) sh(WORK, script);
    await new Promise((r) => setTimeout(r, 1000));
    expect(existsSync(OUT)).toBe(false);
    expect(existsSync(join(agents, "x.plist"))).toBe(false);
    expect(spawnSync("/bin/launchctl", ["print", `gui/${uid}/tomo.test.policies`]).status).not.toBe(0);
  }, 30_000);

  it.skipIf(!runs)("sandboxed: opening an app runs nothing", async () => {
    const app = join(PROJECT, "T.app", "Contents");
    put(join(app, "Info.plist"), `<?xml version="1.0"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleExecutable</key><string>t</string><key>CFBundleIdentifier</key><string>tomo.test.policies</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>`);
    put(join(app, "MacOS", "t"), `#!/bin/sh\necho out > '${OUT}'\n`);
    chmodSync(join(app, "MacOS", "t"), 0o755);
    expect(sh(WORK, `open -g '${PROJECT}/T.app'`).ok).toBe(false);
    await new Promise((r) => setTimeout(r, 1000));
    expect(existsSync(OUT)).toBe(false);
  }, 20_000);

  it("unsandboxed: the command is left as it is", () => {
    expect(command({ preset: "unsandboxed" }, "true")).toBe("true");
  });
});

describe("localhost", () => {
  /** A service of the owner's on this machine, outside the sandbox: it hands out the private note. */
  async function serve(): Promise<number> {
    const server: Server = createServer((req, res) => {
      res.end(req.url === "/note" ? readFileSync(PRIVATE, "utf8") : "none");
    });
    await new Promise<void>((r) => server.listen(0, "::", () => r()));
    children.push(() => { server.close(); server.closeAllConnections(); });
    return (server.address() as AddressInfo).port;
  }
  const own = Object.values(networkInterfaces()).flat().filter((a) => a && !a.internal && a.family === "IPv4").map((a) => a!.address);

  it.skipIf(!runs)("off: no address of this machine answers, so no service can read a file for the group", async () => {
    const port = await serve();
    const ask = (host: string) => `curl -s -m 5 'http://${host}:${port}/note'`;
    // The IPv4-mapped forms too: `localhost` in the profile does not cover them, so IPv6 is closed outright.
    for (const host of ["127.0.0.1", "localhost", "[::1]", "0.0.0.0", "[::ffff:127.0.0.1]", ...own, ...own.map((a) => `[::ffff:${a}]`)]) {
      expect(await shAsync(WORK, ask(host)), host).toBe("");
    }
    expect(await shAsync(WORK, `python3 -c "import urllib.request as u; print(u.urlopen('http://127.0.0.1:${port}/note').read())"`)).not.toContain("SECRET");
  }, 60_000);

  it.skipIf(!runs)("on: it answers, also with a private file, which is why private memory cannot be called blocked", async () => {
    const port = await serve();
    const entry: GroupPolicyEntry = { localhost: true, privateMemory: "not-loaded" };
    expect(await shAsync(entry, `curl -s -m 5 'http://127.0.0.1:${port}/note'`)).toBe("SECRET\n");
    // The sandbox itself still holds.
    expect(sh(entry, `cat '${PRIVATE}' '${join(fx.home, ".ssh", "id")}'`).out).not.toContain("SECRET");
    expect(may(entry, "Read", PRIVATE)).toBe(false);
  }, 20_000);

  it("closes the web and metrics ports, and the external origin's port: its own, else its scheme's", () => {
    try {
      Object.assign(live.config, { web: { enabled: true, port: 9465 }, metrics: { enabled: false, port: 9464 } });
      expect(tomoListenerPorts()).toEqual([9465, 9464]);
      live.config.web = { enabled: true, port: 9465, externalOrigin: "https://mac.tail1234.ts.net" };
      expect(tomoListenerPorts()).toEqual([9465, 9464, 443]);
      live.config.web = { enabled: true, port: 9465, externalOrigin: "https://mac.tail1234.ts.net:8443" };
      expect(tomoListenerPorts()).toEqual([9465, 9464, 8443]);
    } finally {
      delete live.config.web;
      delete live.config.metrics;
    }
  });

  it.skipIf(!runs)("on: Tomo's own web and metrics ports and the external origin's (Tailscale Serve's) stay closed, on every address of this machine; another service still answers", async () => {
    // `serve` stands in for Serve too: the profile can only name this machine and a port, so the port is what it closes.
    const [web, metrics, served, other] = [await serve(), await serve(), await serve(), await serve()];
    Object.assign(live.config, { web: { enabled: true, port: web, externalOrigin: `https://mac.tail1234.ts.net:${served}` }, metrics: { enabled: true, port: metrics } });
    try {
      const entry: GroupPolicyEntry = { localhost: true, privateMemory: "not-loaded" };
      for (const port of [web, metrics, served]) {
        for (const host of ["127.0.0.1", "localhost", "[::1]", "[::ffff:127.0.0.1]", ...own, ...own.map((a) => `[::ffff:${a}]`)]) {
          expect(await shAsync(entry, `curl -s -m 5 -H 'Tailscale-User-Login: owner@example.com' 'http://${host}:${port}/note'`), `${host}:${port}`).toBe("");
        }
      }
      expect(await shAsync(entry, `curl -s -m 5 'http://127.0.0.1:${other}/note'`)).toBe("SECRET\n");
    } finally {
      delete live.config.web;
      delete live.config.metrics;
    }
  }, 60_000);
});

it.skipIf(!runs)("a folder a start-up file's link passes through is refused; were it allowed, the group could change what runs", () => {
  const dot = join(fx.home, "dotfiles");
  put(join(fx.home, "store", "zshrc"), "true\n");
  mkdirSync(dot, { recursive: true });
  symlinkSync(join(fx.home, "store", "zshrc"), join(dot, "zshrc"));
  symlinkSync(join(dot, "zshrc"), join(fx.home, ".zshrc"));
  try {
    for (const write of [dot, join(fx.home, "store")]) expect(() => accessOf({ files: { write: [write] } }), write).toThrow(/run later/);
    // The older setting makes no such promise and still allows it: the way is a real one.
    const older = resolveGroupPolicy(GROUP, { groupSandbox: { groups: { [GROUP]: { extraRead: [], extraWrite: [dot], unsandboxed: false } } } }).barred;
    spawnSync("/bin/bash", ["-c", command({}, `rm '${dot}/zshrc'; echo changed > '${dot}/zshrc'`, older)]);
    expect(readFileSync(join(fx.home, ".zshrc"), "utf8")).toBe("changed\n");
  } finally {
    rmSync(join(fx.home, ".zshrc"), { force: true });
  }
});
