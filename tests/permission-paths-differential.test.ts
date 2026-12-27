import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

/**
 * The guards' path resolution before and after it took a path with no link on
 * the way in one realpath(3) call (docs/regression-confidence.md, "Differential
 * testing"): the code before (tests/helpers/permission-paths-before.ts) is the
 * oracle, in this process, swapped in for `realResolve`, `placesOnTheWay` and
 * `isAmbiguousPath` where the policy modules import them. Generated trees, and
 * steps that change them (files made, removed and replaced, imports added and
 * dropped, a folder swapped for a link, renames, chains, loops, hard links, a
 * folder that cannot be read); after each step both are asked the same
 * questions, and any difference fails with the seed that made it.
 *
 * Asked, by both sides: each primitive on paths in the tree and other
 * spellings of them (case, Unicode form, `..`, a trailing slash, through a
 * link); the owner's instruction files found, walked and kept; the write
 * refusal of the memory store and `upsert_person`; the group path policy, and
 * its decision for Read, Write and Edit. Then a shadow pass of more decisions
 * by the code after, every primitive call in them asked of the oracle too. One
 * difference is intended, and not one of these: the policy resolves what a
 * group may not write only for a write.
 *
 * PATHS_SEED and PATHS_SEQUENCES change the sample.
 */

/** `before`: the oracle answers. `shadow`: the code after answers, and every call is asked of the oracle too, a difference kept. */
const mode = vi.hoisted(() => ({ before: false, shadow: false, differences: [] as string[] }));
vi.mock("../src/agent/permission-paths.js", async (importOriginal) => {
  const now = await importOriginal<typeof import("../src/agent/permission-paths.js")>();
  const before = await import("./helpers/permission-paths-before.js");
  const { isDeepStrictEqual } = await import("node:util");
  const swap = <A extends unknown[], R>(name: string, after: (...args: A) => R, oracle: (...args: A) => R) => (...args: A): R => {
    if (mode.before) return oracle(...args);
    const got = after(...args);
    if (mode.shadow) {
      const want = oracle(...args);
      if (!isDeepStrictEqual(got, want)) mode.differences.push(`${name}(${JSON.stringify(args)}): ${JSON.stringify(got)}, before ${JSON.stringify(want)}`);
    }
    return got;
  };
  return {
    ...now,
    realResolve: swap("realResolve", now.realResolve, before.realResolve),
    placesOnTheWay: swap("placesOnTheWay", now.placesOnTheWay, before.placesOnTheWay),
    isAmbiguousPath: swap("isAmbiguousPath", now.isAmbiguousPath, before.isAmbiguousPath),
  };
});
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const paths = await import("../src/agent/permission-paths.js");
const { groupPathPolicy, groupPathDenial } = await import("../src/agent/group-fs-policy.js");
const { forgetOwnerInstructions, isOwnerInstructionPath, ownerInstructions, ownerInstructionsNow, ownerInstructionWriteRefusal, MEMO_MS } = await import("../src/agent/owner-instructions.js");

const SEED = Number(process.env.PATHS_SEED ?? 20261227);
// The code before resolves a deep path slowly, which bounds the sample a run can afford: PATHS_SEQUENCES=400 for a deeper one.
const SEQUENCES = Number(process.env.PATHS_SEQUENCES ?? 16);
const STEPS = 6;
/** Paths each primitive is asked about at each step, drawn from every spelling of every path in the tree. */
const PROBES = 24;
/** Of those, the paths the refusals and the group decisions are asked about, by both sides; and more, in the shadow pass. */
const DECIDE = 3;
const SHADOW = 4;

/** mulberry32: the same seed gives the same sequence on every machine. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The temp dir, as for other tests' trees: the policy asked here does not grant it (its temp dirs are named).
const top = realpathSync.native(mkdtempSync(join(tmpdir(), "tomo-paths-diff-")));
/** Every folder searchable and listable again, a locked one moved since included, so that it can be removed. */
const unlock = (dir: string) => execFileSync("/bin/chmod", ["-R", "u+rwx", dir]);
afterAll(() => {
  unlock(top);
  rmSync(top, { recursive: true, force: true });
});
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-27T00:00:00Z"));
});
afterAll(() => vi.useRealTimers());

const DIRS = ["docs", "Docs", "notes", "café", "proj", "a b", ".claude", "rules", "deep"];
const FILES = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "a.md", "A.md", "b.md", "café.md", "x.txt"];
const INSTRUCTION = new Set(["CLAUDE.md", "CLAUDE.local.md"]);

interface World { root: string; home: string; tomoHome: string; ws: string; elsewhere: string }

function world(i: number): World {
  const root = join(top, `w${i}`);
  const home = join(root, "home");
  const tomoHome = join(home, ".tomo");
  const ws = join(tomoHome, "workspace");
  const elsewhere = join(root, "elsewhere");
  for (const dir of [join(ws, "memory", "private"), join(ws, "docs"), elsewhere, join(root, "tmp")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(ws, "CLAUDE.md"), "@docs/a.md\n");
  writeFileSync(join(ws, "docs", "a.md"), "a\n");
  return { root, home, tomoHome, ws, elsewhere };
}

/** Every entry under `dir`, links included and not followed; a folder that cannot be listed ends there. */
function entries(dir: string): string[] {
  const out: string[] = [];
  const walk = (at: string) => {
    let names: string[];
    try { names = readdirSync(at); } catch { return; }
    for (const name of names) {
      const p = join(at, name);
      out.push(p);
      try { if (lstatSync(p).isDirectory()) walk(p); } catch { /* gone */ }
    }
  };
  walk(dir);
  return out;
}

function step(w: World, random: () => number): string {
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const all = entries(w.root);
  const dirs = [w.ws, w.home, w.elsewhere, ...all.filter((p) => { try { return lstatSync(p).isDirectory(); } catch { return false; } })];
  const files = all.filter((p) => { try { return lstatSync(p).isFile(); } catch { return false; } });
  const links = all.filter((p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } });
  const instruction = files.filter((p) => INSTRUCTION.has(basename(p)) || p.includes("/.claude/rules/"));
  const token = (from: string): string => {
    const target = pick([...files, ...dirs, join(pick(dirs), pick(FILES))]);
    const kind = random();
    if (kind < 0.5) return relative(dirname(from), target) || ".";
    if (kind < 0.65) return target;
    if (kind < 0.75 && target.startsWith(`${w.home}/`)) return `~/${relative(w.home, target)}`;
    if (kind < 0.85) return relative(dirname(from), target).toUpperCase() || ".";
    return relative(dirname(from), target).normalize("NFD") || ".";
  };
  const op = Math.floor(random() * 12);
  try {
    switch (op) {
      case 0: { const d = join(pick(dirs), pick(DIRS)); mkdirSync(d, { recursive: true }); return `mkdir ${d}`; }
      case 1: case 2: {
        const f = join(pick(dirs), pick(FILES));
        writeFileSync(f, `${Array.from({ length: 1 + Math.floor(random() * 3) }, () => `@${token(f)}`).join(" ")}\n`);
        return `write ${f}`;
      }
      case 3: {
        if (instruction.length === 0) return "no instruction file";
        const f = pick(instruction);
        writeFileSync(f, `${readFileSync(f, "utf8")}see @${token(f)}\n`);
        return `import added to ${f}`;
      }
      case 4: {
        if (instruction.length === 0) return "no instruction file";
        const f = pick(instruction);
        writeFileSync(f, "no imports\n");
        return `imports dropped from ${f}`;
      }
      case 5: {
        const p = pick([...files, ...links]);
        if (p === undefined) return "nothing to remove";
        unlinkSync(p);
        return `rm ${p}`;
      }
      case 6: {
        const from = pick([...files, ...dirs.filter((d) => d.startsWith(`${w.ws}/`))]);
        if (from === undefined) return "nothing to rename";
        const to = join(pick(dirs), pick([...FILES, ...DIRS]));
        if (to.startsWith(`${from}/`)) return "rename into itself";
        renameSync(from, to);
        return `mv ${from} ${to}`;
      }
      case 7: {
        // A folder swapped for a link: to where it was moved, or elsewhere.
        const d = pick(dirs.filter((x) => x.startsWith(`${w.ws}/`) && !x.endsWith("/memory") && !x.includes("/memory/")));
        if (d === undefined) return "no folder to swap";
        const moved = `${d}-moved`;
        renameSync(d, moved);
        const target = random() < 0.5 ? moved : pick(dirs.filter((x) => x !== d && !x.startsWith(`${d}/`)));
        symlinkSync(random() < 0.5 ? target : relative(dirname(d), target) || ".", d);
        return `swapped ${d} for a link to ${target}`;
      }
      case 8: {
        if (links.length === 0) return "no link";
        const l = pick(links);
        unlinkSync(l);
        mkdirSync(l);
        return `link ${l} replaced by a folder`;
      }
      case 9: {
        // A link to a file, a folder, another link (a chain), nothing (dangling), or itself in two hops (a loop).
        const at = join(pick(dirs), pick([...FILES, ...DIRS]));
        const kind = random();
        if (kind < 0.04) {
          const other = join(dirname(at), `loop-${Math.floor(random() * 1e6)}`);
          symlinkSync(other, at);
          symlinkSync(at, other);
          return `loop ${at} ${other}`;
        }
        const target = kind < 0.35 ? join(pick(dirs), `missing-${pick(FILES)}`) : pick([...files, ...dirs, ...links]);
        symlinkSync(random() < 0.5 ? target : relative(dirname(at), target) || ".", at);
        return `ln -s ${target} ${at}`;
      }
      case 10: {
        if (files.length === 0) return "no file";
        const f = pick(files);
        const at = join(pick(dirs), `hard-${pick(FILES)}`);
        linkSync(f, at);
        return `ln ${f} ${at}`;
      }
      default: {
        if (process.getuid?.() === 0) return "root reads anything";
        const d = pick(dirs.filter((x) => x.startsWith(`${w.ws}/`)));
        if (d === undefined) return "no folder to lock";
        chmodSync(d, random() < 0.5 ? 0o000 : 0o311);
        return `chmod ${d}`;
      }
    }
  } catch (err) {
    return `failed (${(err as NodeJS.ErrnoException).code ?? String(err)})`;
  }
}

/**
 * `p` and other spellings of it: case, Unicode form, `.`, `..` and `//` inside
 * and as the last name, a trailing slash, the data volume's own name in either
 * case, through a link that leads to its folder, relative.
 */
function spellings(w: World, p: string, links: readonly string[], random: () => number): string[] {
  const out = [p, p.toUpperCase(), p.normalize("NFD"), `${p}/`, `${p}//`, `${p}/.`, `${p}/..`, `${dirname(p)}//${basename(p)}`, `${dirname(p)}/./${basename(p)}`, `${dirname(p)}/x/../${basename(p)}`,
    join(p, "child.md"), join(p, "new", "deeper.md"), `/System/Volumes/Data${p}`, `/system/volumes/data${p}`];
  const swapped = p.replace(/\/([^/]+)$/, (_, name: string) => `/${name[0] === name[0]!.toUpperCase() ? name.toLowerCase() : name.toUpperCase()}`);
  out.push(swapped);
  if (p.startsWith(`${w.ws}/`)) out.push(relative(w.ws, p));
  for (const link of links.slice(0, 3)) {
    if (random() < 0.5) out.push(join(link, basename(p)), join(link, "..", basename(p)));
  }
  return out;
}

const FIXED = ["/", "/tmp", "/var", "/private/var", "/etc/hosts", "/private/etc/../var", "/System", "/System/Volumes/Data", "/system/volumes/data", "/System/Volumes/Data/private/var", "/.nofollow/etc", "/.resolve/1/etc", " /etc"];

interface Answers { [question: string]: unknown }

/**
 * One side's answers about `w`: the primitives on `probes`, the decisions on
 * `decide`. `home` keeps each side's kept walk apart (`/` or `/./` after it
 * names the same home).
 */
function ask(w: World, probes: readonly string[], decide: readonly string[], home: string): Answers {
  const out: Answers = {};
  for (const p of probes) {
    out[`realResolve canonical ${p}`] = paths.realResolve(p, w.ws, true);
    out[`realResolve ${p}`] = paths.realResolve(p, w.ws);
    // As spelled too: a program named in config.json reaches it unnormalized.
    if (p.startsWith("/")) out[`placesOnTheWay ${p}`] = [paths.placesOnTheWay(p), paths.placesOnTheWay(paths.abs(p, "/"))];
    out[`isAmbiguousPath ${p}`] = paths.isAmbiguousPath(p, w.ws);
  }
  const found = ownerInstructions(w.ws, home);
  out.found = found;
  const now = ownerInstructionsNow(w.ws, home);
  out.foundNow = now;
  for (const p of decide) {
    const target = paths.abs(p, w.ws);
    out[`isOwnerInstructionPath ${p}`] = isOwnerInstructionPath(target, now);
    out[`ownerInstructionWriteRefusal ${p}`] = ownerInstructionWriteRefusal(target, w.ws, home);
  }
  const policy = groupPathPolicy({ workspaceDir: w.ws, privateDir: join(w.ws, "memory", "private"), homeSceneDir: join(w.ws, "home"), tomoHome: w.tomoHome, dataDirs: [], userHome: home, tempDirs: [join(w.root, "tmp")] });
  out.policy = policy;
  for (const p of decide) {
    out[`Read ${p}`] = groupPathDenial("Read", { file_path: p }, w.ws, policy);
    out[`Write ${p}`] = groupPathDenial("Write", { file_path: p, content: "x" }, w.ws, policy);
    out[`Edit ${p}`] = groupPathDenial("Edit", { file_path: p, old_string: "a", new_string: "b" }, w.ws, policy);
  }
  return out;
}

it(`answers as the code before it did, over ${SEQUENCES} generated sequences of ${STEPS} steps (PATHS_SEED=${SEED})`, () => {
  forgetOwnerInstructions();
  let asked = 0;
  for (let i = 0; i < SEQUENCES; i++) {
    const seed = SEED + i;
    const random = prng(seed);
    const w = world(i);
    const ops: string[] = [];
    // Each tree's modes are restored and the tree removed whether its steps pass or not.
    try {
      for (let s = 0; s <= STEPS; s++) {
        if (s > 0) ops.push(step(w, random));
        // Now and then past the kept walk, for both sides at once.
        if (random() < 0.25) vi.setSystemTime(Date.now() + MEMO_MS + 1);
        const all = entries(w.root);
        const links = all.filter((p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } });
        const pool = [...new Set(all.flatMap((p) => spellings(w, p, links, random)))];
        const sample = Array.from({ length: Math.min(PROBES, pool.length) }, () => pool.splice(Math.floor(random() * pool.length), 1)[0]!);
        const probes = [...sample, ...FIXED, join(w.ws, "docs", "a.md"), `/System/Volumes/Data${w.ws}/docs/a.md`];
        const decide = [join(w.ws, "docs", "a.md"), ...sample.slice(0, DECIDE)];
        const why = (what: string) => `PATHS_SEED=${seed} PATHS_SEQUENCES=1, step ${s}: ${what}\nsteps: ${ops.join("; ")}`;
        mode.before = true;
        const before = ask(w, probes, decide, w.home);
        mode.before = false;
        const after = ask(w, probes, decide, `${w.home}/`);
        for (const question of Object.keys(before)) expect(after[question], why(question)).toEqual(before[question]);
        asked += Object.keys(before).length;
        mode.shadow = true;
        ask(w, [], sample.slice(DECIDE, DECIDE + SHADOW), `${w.home}/./`);
        mode.shadow = false;
        expect(mode.differences.splice(0), why("the shadow pass")).toEqual([]);
      }
    } finally {
      mode.before = false;
      mode.shadow = false;
      mode.differences.length = 0;
      unlock(w.root);
      rmSync(w.root, { recursive: true, force: true });
    }
  }
  expect(asked).toBeGreaterThan(SEQUENCES * STEPS * 50);
}, 600_000);
