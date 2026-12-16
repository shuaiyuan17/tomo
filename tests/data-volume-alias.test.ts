import { afterAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
const { realResolve } = await import("../src/agent/permission-paths.js");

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

describe.each(SPELLINGS)("%s", (_name, spell) => {
  it.skipIf(!aliases)("is the same file (or the rest proves nothing)", () => {
    expect(readFileSync(spell(OUTSIDE), "utf8")).toBe("x");
  });

  it.each([["private memory", PRIVATE], ["the config file", CONFIG], ["Tomo's state", STATE], ["a file outside the workspace", OUTSIDE]])(
    "does not open %s to a group's file tools", (_what, file) => {
      // Without the firmlink (Linux) `..` climbs out of names that do not exist; nothing to read there.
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
    expect(allowed("Read", { file_path: spell(OWN) })).toBe(true);
  });
});

it("a name that does not exist yet is judged the same way", () => {
  expect(realResolve(`${DATA}/no-such-dir/x`, "/", true)).toBe("/no-such-dir/x");
  expect(allowed("Read", { file_path: `${DATA}${fx.root}/later/x` })).toBe(false);
});

it.skipIf(!aliases)("the sandbox profile and a permission request name the path the kernel matches", () => {
  expect(kernelRealPath(DATA + PRIVATE)).toBe(PRIVATE);
  expect(kernelRealPath(`${DATA}${fx.root}/later/x`)).toBe(join(fx.root, "later", "x"));
});

it.skipIf(process.platform !== "darwin")("the system directories themselves stay readable, and the data volume's mount point keeps its name", () => {
  expect(allowed("Read", { file_path: "/System/Library/CoreServices/SystemVersion.plist" })).toBe(true);
  expect(realResolve(DATA, "/", true)).toBe(DATA);
});
