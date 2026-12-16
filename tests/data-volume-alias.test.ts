import { afterAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { accessFrom } from "./helpers/group-access.js";
import type { GateDecision } from "../src/runtime/tool-gate.js";

// ---------------------------------------------------------------------------
// One file, several names. On macOS `/Users/x` is also
// `/System/Volumes/Data/Users/x` (a firmlink, which realpath(3) does not
// undo), and `/.nofollow/Users/x`. Every group turn may read `/System`, so a
// guard that compares names has to compare the kernel's.
// ---------------------------------------------------------------------------

const fx = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  // On the boot disk, where a real ~/.tomo is: on another volume realpath(3)
  // does undo the long name, and these tests would pass with the bug in place.
  // The system temp dir is there, and is a group's to read only while it is
  // TMPDIR (or /tmp), so TMPDIR points into the fixture from here on.
  const base = process.platform === "darwin" ? os.tmpdir() : path.join(process.cwd(), "node_modules", ".cache");
  fs.mkdirSync(base, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, "tomo-alias-")));
  process.env.TMPDIR = path.join(root, "tmp");
  const tomoHome = path.join(root, "home", ".tomo");
  return { root, tomoHome, ws: path.join(tomoHome, "workspace") };
});

vi.mock("../src/config.js", () => ({
  config: { workspaceDir: fx.ws, tomoHome: fx.tomoHome, sessionsDir: join(fx.tomoHome, "data", "sessions") },
}));
vi.mock("../src/workspace/index.js", () => ({
  MEMORY_DIR: join(fx.ws, "memory"),
  PRIVATE_MEMORY_DIR: join(fx.ws, "memory", "private"),
  HOME_SCENE_DIR: join(fx.ws, "home"),
  PRIVATE_MEMORY_SUBDIR: "private",
}));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { attachmentBarredFor, isPrivateAttachmentPath, privateMemoryGate } = await import("../src/agent/private-memory-guard.js");
const { claudeToolCall } = await import("../src/agent/claude-tool-call.js");
const { kernelRealPath } = await import("../src/agent/bash-sandbox.js");
const { landsIn } = await import("../src/agent/bash-write-targets.js");
const { isAmbiguousPath, realResolve } = await import("../src/agent/permission-paths.js");

const GROUP = "telegram:-100555";
const DATA = "/System/Volumes/Data";
const PRIVATE = join(fx.ws, "memory", "private", "note.md");
const CONFIG = join(fx.tomoHome, "config.json");
const STATE = join(fx.tomoHome, "data", "usage.ndjson");
const OUTSIDE = join(fx.root, "home", "elsewhere.txt");
const OWN = join(fx.ws, "notes", "public.md");
for (const file of [PRIVATE, CONFIG, STATE, OUTSIDE, OWN]) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "x");
}
afterAll(() => rmSync(fx.root, { recursive: true, force: true }));

const gate = privateMemoryGate(GROUP, () => "group-session");
const allowed = (tool: string, input: Record<string, unknown>) => (gate(claudeToolCall(tool, input)) as GateDecision).allow;
const first = (p: string) => p.split("/")[1]!;

/** Other names of `p`. Each one opens the same file where `aliases` says it does. */
const SPELLINGS: Array<[string, (p: string) => string]> = [
  ["the data volume's own path", (p) => DATA + p],
  ["the same in another case", (p) => "/system/VOLUMES/data" + p],
  ["a .. across the firmlink", (p) => `${DATA}/${first(p)}/..${p}`],
  ["two .. across the firmlink", (p) => `${DATA}/${first(p)}/../..${p}`],
  ["/.nofollow", (p) => "/.nofollow" + p],
  ["/.nofollow over the data volume", (p) => "/.nofollow" + DATA + p],
];
/** Does this host have the aliases, and does realpath(3) leave them as typed? */
const aliases = process.platform === "darwin" && existsSync(DATA + OUTSIDE) && realpathSync.native(DATA + OUTSIDE) !== OUTSIDE;

describe.each(SPELLINGS)("%s", (name, spell) => {
  // Without a firmlink this one climbs to a name under /System that does not exist: no file, nothing to refuse.
  const nothingThere = !aliases && name.startsWith("two ..");
  it.skipIf(!aliases)("is the same file (or the rest proves nothing)", () => {
    expect(readFileSync(spell(OUTSIDE), "utf8")).toBe("x");
  });

  it.skipIf(nothingThere).each([["private memory", PRIVATE], ["the config file", CONFIG], ["Tomo's state", STATE], ["a file outside the workspace", OUTSIDE]])(
    "does not open %s to a group's file tools", (_what, file) => {
      const path = spell(file);
      expect(allowed("Read", { file_path: path })).toBe(false);
      expect(allowed("Write", { file_path: path, content: "x" })).toBe(false);
      expect(allowed("Grep", { path: dirname(path), pattern: "x" })).toBe(false);
      expect(allowed("Glob", { pattern: `${dirname(path)}/*` })).toBe(false);
      expect(attachmentBarredFor(path, "group-session", GROUP, () => undefined, () => undefined)).toBe(true);
    });

  it.skipIf(!aliases)("is judged by the kernel's name, for a deny and for an allow", () => {
    expect(isPrivateAttachmentPath(spell(PRIVATE))).toBe(true);
    expect(realResolve(spell(OWN), "/", true)).toBe(OWN);
    // A file that is the group's to read stays so by any name that means one file to everyone.
    expect(allowed("Read", { file_path: spell(OWN) })).toBe(!isAmbiguousPath(spell(OWN), fx.ws));
  });
});

it("a name that does not exist yet is judged the same way", () => {
  expect(realResolve(`${DATA}/no-such-dir/x`, "/", true)).toBe("/no-such-dir/x");
  expect(allowed("Read", { file_path: `${DATA}${fx.root}/later/x` })).toBe(false);
});

describe("a path that is one file to the guard and another to the program that opens it", () => {
  // The CLI's file tools tidy `..` away as text before opening; the kernel steps up from where a link leads.
  const LINK = join(fx.ws, "notes", "link");
  mkdirSync(join(fx.ws, "notes", "a", "b", "c"), { recursive: true });
  symlinkSync(join(fx.ws, "notes", "a", "b", "c"), LINK);
  const up = (p: string) => `${LINK}/${"../".repeat(LINK.split("/").length - 1)}${p.slice(1)}`;
  const opens = (p: string) => ({
    read: allowed("Read", { file_path: p }),
    write: allowed("Write", { file_path: p, content: "x" }),
    grep: allowed("Grep", { path: p, pattern: "x" }),
    glob: allowed("Glob", { pattern: `${p}/*` }),
    list: allowed("LS", { path: p }),
    attach: !attachmentBarredFor(p, "group-session", GROUP, () => undefined, () => undefined),
  });
  const nothing = { read: false, write: false, grep: false, glob: false, list: false, attach: false };
  const SYSTEM_LINK = "/System/Library/Frameworks/AppKit.framework/Resources";

  it.each([["private memory", PRIVATE], ["the config file", CONFIG], ["a file outside the workspace", OUTSIDE]])(
    "link/../..: %s", (_what, file) => {
      expect(resolvePath(up(file))).toBe(file); // what the CLI opens
      expect(opens(up(file))).toEqual(nothing);
      expect(opens(up(DATA + file))).toEqual(nothing);
    });

  it.skipIf(!aliases)("the same through a link of the system's own, also for a group whose file tools go anywhere", () => {
    const everywhere = privateMemoryGate(GROUP, () => "group-session", undefined, accessFrom(() => ({ groups: { [GROUP]: { extraRead: [], extraWrite: [], unsandboxed: true } } })));
    for (const file of [PRIVATE, CONFIG, STATE, OUTSIDE]) for (const target of [file, DATA + file]) {
      const p = `${SYSTEM_LINK}/${"../".repeat(5)}${target.slice(1)}`;
      expect(resolvePath(p)).toBe(target);
      expect(opens(p), p).toEqual(nothing);
      expect((everywhere(claudeToolCall("Read", { file_path: p })) as GateDecision).allow).toBe(false);
    }
  });

  it.each(["/.vol/1/2", "/.nofollow/etc/hosts", "/usr/../.nofollow/etc/hosts", "//.resolve/1/etc/hosts"])("a special prefix: %s", (p) => {
    expect(opens(p)).toEqual(nothing);
    expect(kernelRealPath(p)).toBeNull();
  });

  it.each([["a space", " "], ["a tab", "\t"], ["a newline", "\n"], ["a no-break space", "\u00a0"]])(
    "%s before the path, which the CLI trims after the hook has seen it", (_what, pad) => {
      const everywhere = privateMemoryGate(GROUP, () => "group-session", undefined, accessFrom(() => ({ groups: { [GROUP]: { extraRead: [], extraWrite: [], unsandboxed: true } } })));
      const dir = dirname(PRIVATE);
      const searches: Array<[string, Record<string, unknown>]> = [
        ["Grep", { path: pad + dir, pattern: "x" }],
        ["Grep", { path: pad + dir, pattern: "x", glob: "*.md" }],
        ["Grep", { path: `${pad}~`, pattern: "x" }],
        ["Grep", { path: `${pad}memory/private`, pattern: "x" }],
        ["Glob", { path: pad + dir, pattern: "*" }],
        ["Glob", { path: pad + fx.ws, pattern: "memory/private/*.md" }],
        ["Glob", { pattern: `${pad}${dir}/*` }],
        ["Glob", { path: "/tmp", pattern: `${pad}${dir}/*` }],
        ["Grep", { path: "/tmp", pattern: "x", glob: `${pad}${dir}/*` }],
        ["LS", { path: pad + dir }],
      ];
      for (const [tool, input] of searches) {
        expect(allowed(tool, input), JSON.stringify(input)).toBe(false);
        expect((everywhere(claudeToolCall(tool, input)) as GateDecision).allow, JSON.stringify(input)).toBe(false);
      }
      expect(landsIn(pad + OUTSIDE, [OUTSIDE], fx.ws, false)).toBe(true);
    });

  it.skipIf(!aliases)("the long name alone is not such a path", () => {
    expect(isAmbiguousPath(DATA + OWN, fx.ws)).toBe(false);
    expect(allowed("Read", { file_path: DATA + OWN })).toBe(true);
  });

  it("an ordinary .. stays an ordinary path", () => {
    expect(allowed("Read", { file_path: join(fx.ws, "notes") + "/a/../public.md" })).toBe(true);
    expect(allowed("Read", { file_path: "notes/a/../public.md" })).toBe(true);
  });

  it("an agent profile's denied paths hold for both readings", () => {
    expect(landsIn(up(DATA + OUTSIDE), [OUTSIDE], fx.ws, false)).toBe(true);
  });
});

it.each(["/System", "/System/Volumes", DATA, `${DATA}/`, "/system/volumes/data"])("no search starts at or above the data volume: %s", (root) => {
  expect(allowed("Grep", { path: root, pattern: "x" })).toBe(false);
  expect(allowed("Grep", { path: root, pattern: "x", glob: `**${PRIVATE}` })).toBe(false);
  expect(allowed("LS", { path: root })).toBe(false);
  expect(allowed("Glob", { path: root, pattern: "**/*.md" })).toBe(false);
  expect(allowed("Glob", { pattern: `${root}/**/*.md` })).toBe(false);
});

it("a search of a system folder beside it still runs", () => {
  expect(allowed("Grep", { path: "/System/Library", pattern: "x" })).toBe(true);
});

it.skipIf(!aliases)("the sandbox profile and a permission request name the path the kernel matches", () => {
  expect(kernelRealPath(DATA + PRIVATE)).toBe(PRIVATE);
  expect(kernelRealPath(`${DATA}${fx.root}/later/x`)).toBe(join(fx.root, "later", "x"));
});

it.skipIf(process.platform !== "darwin")("the system directories themselves stay readable, and the data volume's mount point keeps its name", () => {
  expect(allowed("Read", { file_path: "/System/Library/CoreServices/SystemVersion.plist" })).toBe(true);
  expect(realResolve(DATA, "/", true)).toBe(DATA);
});
