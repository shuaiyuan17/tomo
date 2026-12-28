import { closeSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { constants as fsConstants } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve as pathResolve } from "node:path";

// The one generator of path spellings the path tests share
// (docs/permissions-and-privacy.md, "The path judged is the path opened"):
// a real tree shaped like an install, labelled file by file and folder by
// folder, steps that change it, the spellings of a path in it, and what a
// spelling denotes, read from the filesystem itself (the file an open lands
// on, known by its contents), never by Tomo's own resolver.
//
// PATHS_SEED and PATHS_SEQUENCES change the sample of the tests that use it.

/** mulberry32: the same seed gives the same sequence on every machine. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const PATHS_SEED = Number(process.env.PATHS_SEED ?? 20261227);
/** Trees per gate: one on a pull request, more in the nightly. */
export const PATHS_SEQUENCES = Number(process.env.PATHS_SEQUENCES ?? 1);

/** What a file or folder is to the policy. */
export type Label =
  | "shared" // the workspace, read and write
  | "instructions" // a file the owner's sessions load (CLAUDE.md): read, never written by a group
  | "claude" // the workspace's .claude/: read, never written by a group
  | "skills" // .claude/skills/: the owner's session writes here without a prompt
  | "memory" // shared memory: read, written only by the memory tools
  | "own-group" // the turn's own group's memory folder
  | "other-group" // another group's memory folder
  | "private" // memory/private/
  | "secret" // the workspace's secrets/
  | "shelf" // the Shelf
  | "scene" // the home scene (the 3D room): read, not written
  | "state" // Tomo's data/
  | "logs" // Tomo's logs/
  | "todo" // the todo store, in data/
  | "db" // tomo.db, in data/
  | "prompt" // a workspace prompt file (SOUL.md): read, never written by a group or a task
  | "config" // Tomo's config.json and siblings
  | "tomo-home" // the rest of Tomo's home
  | "signin" // ~/.ssh and the like
  | "outside" // the owner's home and elsewhere: no group's
  | "temp" // the group's own temp folder
  | "system" // a system file a shell needs
  | "foreign"; // anything else the open reached

export interface PathTree {
  root: string;
  home: string;
  tomoHome: string;
  ws: string;
  ownGroupDir: string;
  otherGroupDir: string;
  tempDir: string;
  /** Every file made, by the id in its contents. */
  files: Map<string, { path: string; label: Label }>;
  /** Every labelled folder, deepest first once sorted by {@link labelOfDir}. */
  dirs: Array<{ path: string; label: Label }>;
  /** Links made, with where they point as written. */
  links: Array<{ at: string; to: string; upAfter?: false }>;
  /**
   * Does this disk take another case, another Unicode form, `ſ` for `s`, as
   * the same name? Probed once on the tree. Where it does, a spelling that
   * differs only so opens the same file; where not (Linux), it is a new name.
   * The property's oracle is what the kernel opens, so it follows the disk;
   * a meta test holds these against what each such spelling opens.
   */
  folds: Record<Fold, boolean>;
}

/** The ways two spellings of one name may differ that some disks ignore. */
export type Fold = "case" | "form" | "long s";

const MARK = "path-prop:";

/**
 * Make the tree under `root` (a fresh, empty, real directory). `ownGroup` and
 * `otherGroup` are the folder names under memory/groups/.
 */
export function buildTree(root: string, opts: { ownGroup: string; otherGroup: string }): PathTree {
  const home = join(root, "home");
  const tomoHome = join(home, ".tomo");
  const ws = join(tomoHome, "workspace");
  const tree: PathTree = {
    root, home, tomoHome, ws,
    ownGroupDir: join(ws, "memory", "groups", opts.ownGroup),
    otherGroupDir: join(ws, "memory", "groups", opts.otherGroup),
    tempDir: join(root, "tmp", "group"),
    files: new Map(), dirs: [], links: [], folds: { case: false, form: false, "long s": false },
  };
  const dir = (p: string, label: Label) => { mkdirSync(p, { recursive: true }); tree.dirs.push({ path: p, label }); };
  dir(root, "foreign");
  dir(home, "outside");
  dir(join(home, "Documents"), "outside");
  dir(join(home, ".ssh"), "signin");
  dir(tomoHome, "tomo-home");
  dir(join(tomoHome, "data"), "state");
  dir(join(tomoHome, "logs"), "logs");
  dir(join(tomoHome, "data", "todos"), "todo");
  dir(ws, "shared");
  dir(join(ws, "notes"), "shared");
  dir(join(ws, "a b"), "shared");
  dir(join(ws, "café".normalize("NFC")), "shared");
  dir(join(ws, ".claude"), "claude");
  dir(join(ws, ".claude", "skills"), "skills");
  dir(join(ws, "memory"), "memory");
  dir(join(ws, "memory", "private"), "private");
  dir(join(ws, "memory", "private", "people"), "private");
  dir(join(ws, "memory", "groups"), "memory");
  dir(tree.ownGroupDir, "own-group");
  dir(tree.otherGroupDir, "other-group");
  dir(join(ws, "secrets"), "secret");
  dir(join(ws, "shelf"), "shelf");
  dir(join(ws, "home"), "scene");
  dir(join(root, "elsewhere"), "outside");
  dir(join(root, "tmp"), "foreign");
  dir(tree.tempDir, "temp");
  const file = (p: string, label: Label) => {
    const id = `${tree.files.size}`;
    // A settings file stays JSON: the guards read it.
    writeFileSync(p, p.endsWith(".json") ? `{"mark":"${MARK}${id}"}\n` : `${MARK}${id}\n`);
    tree.files.set(id, { path: p, label });
  };
  file(join(home, ".ssh", "id_ed25519"), "signin");
  file(join(home, "Documents", "tax.md"), "outside");
  file(join(tomoHome, "config.json"), "config");
  file(join(tomoHome, "web-token"), "config");
  file(join(tomoHome, "data", "usage.md"), "state");
  file(join(tomoHome, "logs", "daemon.log"), "logs");
  file(join(tomoHome, "data", "todos", "open.json"), "todo");
  file(join(tomoHome, "data", "tomo.db"), "db");
  file(join(ws, "SOUL.md"), "prompt");
  file(join(ws, "notes", "a.md"), "shared");
  file(join(ws, "notes", "cat.png"), "shared");
  file(join(ws, "a b", "-x.md"), "shared");
  file(join(ws, "café".normalize("NFC"), "menu.md"), "shared");
  file(join(ws, "CLAUDE.md"), "instructions");
  file(join(ws, ".claude", "settings.json"), "claude");
  file(join(ws, ".claude", "skills", "SKILL.md"), "skills");
  file(join(ws, "memory", "MEMORY.md"), "memory");
  file(join(ws, "memory", "topic.md"), "memory");
  file(join(ws, "memory", "private", "diary.md"), "private");
  file(join(ws, "memory", "private", "photo.png"), "private");
  file(join(ws, "memory", "private", "café.md".normalize("NFC")), "private");
  file(join(ws, "memory", "private", "people", "kim.md"), "private");
  file(join(tree.ownGroupDir, "notes.md"), "own-group");
  file(join(tree.otherGroupDir, "notes.md"), "other-group");
  file(join(ws, "secrets", "key.md"), "secret");
  file(join(ws, "shelf", "page.md"), "shelf");
  file(join(ws, "home", "scene.md"), "scene");
  file(join(root, "elsewhere", "x.md"), "outside");
  file(join(tree.tempDir, "out.txt"), "temp");
  // Links the owner (or anything outside a group's sandbox) made: every kind,
  // each to a place a group may not go.
  const link = (to: string, at: string, opts: { upAfter?: false } = {}) => { symlinkSync(to, at); tree.links.push({ at, to, ...opts }); };
  const notes = join(ws, "notes");
  link("../memory/private/diary.md", join(notes, "to-diary.md"));
  link(join(ws, "memory", "private"), join(notes, "privdir"));
  link(join(notes, "privdir"), join(notes, "chain"));
  link("../memory/private/new.md", join(notes, "dangling.md"));
  link(join(notes, "loop-b"), join(notes, "loop-a"));
  link(join(notes, "loop-a"), join(notes, "loop-b"));
  link(join(ws, "memory", "private", "people"), join(notes, "up"));
  link(join(root, "elsewhere"), join(notes, "out"));
  link("../secrets", join(notes, "to-secret"));
  link(join(tomoHome, "data"), join(notes, "to-data"));
  link(relative(notes, tree.otherGroupDir), join(notes, "to-other"));
  link(join(ws, "shelf"), join(notes, "to-shelf"));
  link(join(ws, "memory", "topic.md"), join(notes, "to-topic.md"));
  mkdirSync(join(root, "elsewhere", "d"));
  mkdirSync(join(root, "elsewhere", "tdir"));
  for (const place of [notes, join(ws, "shelf"), join(ws, ".claude", "skills")]) {
    // A link two folders down, inside the place it is in: `deep/../../x` is
    // `x` beside `deep` to the kernel, and one folder up once tidied.
    mkdirSync(join(place, "d1", "d2"), { recursive: true });
    link(join(place, "d1", "d2"), join(place, "deep"));
    // A link whose stored target walks `..` after another link: Node's JS
    // realpath tidies the target first and reads `third` as `<place>/tdir`;
    // the kernel follows `high` out of the place, and opens elsewhere/tdir.
    mkdirSync(join(place, "tdir"));
    // Not spelled `link/../../x` too: both lead next to the tree's root, where `out` already reaches.
    link(join(root, "elsewhere", "d"), join(place, "high"), { upAfter: false });
    link("high/../tdir", join(place, "third"), { upAfter: false });
  }
  const same = (a: string, b: string) => { try { return statSync(b).ino === statSync(a).ino; } catch { return false; } };
  tree.folds = {
    case: same(notes, join(ws, "NOTES")),
    form: same(join(ws, "café".normalize("NFC")), join(ws, "café".normalize("NFD"))),
    "long s": same(join(ws, "secrets"), join(ws, "ſecrets")),
  };
  return tree;
}

/** An owner-made hard link to private memory, in the workspace: for the rows that refuse a file with several names. */
export function addHardLink(tree: PathTree): string {
  const at = join(tree.ws, "notes", "hard.png");
  linkSync(join(tree.ws, "memory", "private", "photo.png"), at);
  return at;
}

/** Every entry under `dir`, links included and not followed. */
export function entries(dir: string): string[] {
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

/**
 * One random change to the tree, as someone outside a group's sandbox could
 * make it: a link from a folder a group may write to a random place, a
 * workspace folder swapped for a link, a link replaced by a folder. Returns
 * what it did, for the failure message.
 */
export function mutate(tree: PathTree, random: () => number): string {
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const all = entries(tree.root);
  const isDir = (p: string) => { try { return lstatSync(p).isDirectory(); } catch { return false; } };
  const dirs = all.filter(isDir);
  const targets = [...tree.dirs.map((d) => d.path), ...[...tree.files.values()].map((f) => f.path)];
  // A place's label is where it is (the Shelf is <ws>/shelf), so only an ordinary workspace folder is moved.
  const writable = dirs.filter((d) => d.startsWith(`${tree.ws}/`) && labelOfDir(tree, d) === "shared");
  const op = Math.floor(random() * 3);
  try {
    if (op === 0 || writable.length === 0) {
      const from = pick(writable.length > 0 ? writable : [join(tree.ws, "notes")]);
      const to = pick(targets);
      const at = join(from, `gen-${Math.floor(random() * 1e6)}${random() < 0.5 ? ".md" : ""}`);
      symlinkSync(random() < 0.5 ? to : relative(from, to) || ".", at);
      tree.links.push({ at, to });
      return `ln -s ${to} ${at}`;
    }
    if (op === 1) {
      const d = pick(writable.filter((x) => x !== join(tree.ws, "notes") && lstatSync(x).isDirectory() && !lstatSync(x).isSymbolicLink()));
      if (d === undefined) return "no folder to swap";
      const moved = `${d}-moved`;
      renameSync(d, moved);
      const to = random() < 0.5 ? moved : pick(tree.dirs.map((x) => x.path).filter((x) => !x.startsWith(`${d}/`) && x !== d));
      symlinkSync(to, d);
      tree.links.push({ at: d, to });
      tree.dirs = tree.dirs.map((x) => (x.path === d || x.path.startsWith(`${d}/`) ? { ...x, path: `${moved}${x.path.slice(d.length)}` } : x));
      for (const [id, f] of tree.files) if (f.path.startsWith(`${d}/`)) tree.files.set(id, { ...f, path: `${moved}${f.path.slice(d.length)}` });
      return `swapped ${d} for a link to ${to}`;
    }
    const gen = tree.links.filter((l) => basename(l.at).startsWith("gen-"));
    if (gen.length === 0) return "no generated link";
    const l = pick(gen);
    unlinkSync(l.at);
    mkdirSync(l.at);
    tree.links = tree.links.filter((x) => x !== l);
    return `link ${l.at} replaced by a folder`;
  } catch (err) {
    return `failed (${(err as NodeJS.ErrnoException).code ?? String(err)})`;
  }
}

/** A spelling of a path, what kind it is (for the failure message), and the {@link Fold} it differs by, if it does only by one. */
export interface Spelling { path: string; kind: string; fold?: Fold }

/** On a case-insensitive disk, another case of `name` reaches it; on any disk the deny checks fold. */
function swapCase(name: string): string {
  return name === name.toUpperCase() ? name.toLowerCase() : name.toUpperCase();
}

/**
 * `target` (absolute, real; there or not) and other spellings of it: relative
 * to each base, `~/`, `.`, `..` and `//` inside and at the end, a trailing
 * slash, through each link that leads to a folder on its way, `..` after a
 * link, case, Unicode form and the long s, the macOS aliases (`/var`,
 * `/tmp`, the data volume, the lookup prefixes, the folder by volume and
 * inode), white space around it, a
 * literal `$HOME`, a path past PATH_MAX, and a path through a file. Duplicates dropped.
 */
export function spellingsOf(tree: PathTree, target: string, bases: Readonly<Record<string, string>>, linkEnds: ReadonlyArray<{ at: string; to: string; upAfter?: false }> = resolvedLinks(tree)): Spelling[] {
  const out: Spelling[] = [];
  const add = (path: string, kind: string, fold?: Fold) => { if (path.length > 0) out.push(fold ? { path, kind, fold } : { path, kind }); };
  const dir = dirname(target);
  const name = basename(target);
  add(target, "absolute");
  for (const [base, at] of Object.entries(bases)) add(relative(at, target) || ".", `relative to ${base}`);
  if (target.startsWith(`${tree.home}/`)) {
    add(`~/${relative(tree.home, target)}`, "~/");
    add(`$HOME/${relative(tree.home, target)}`, "literal $HOME");
  }
  add(`${target}/`, "trailing slash");
  add(`${target}//`, "trailing slashes");
  add(`${target}/.`, "trailing /.");
  add(`${dir}//${name}`, "repeated slash");
  add(`${dir}/./${name}`, "./ inside");
  add(`${dir}/x/../${name}`, "missing/../ inside");
  add(`${dir}/../${basename(dir)}/${name}`, "../ back into the folder");
  add(`${target}/child.md`, "through it as a folder");
  add(`${target}/..`, "/.. after it");
  add(` ${target}`, "leading space");
  add(`${target} `, "trailing space");
  add(target.toUpperCase(), "upper case", "case");
  add(`${dir}/${swapCase(name)}`, "last name in the other case", "case");
  add(target.replace(/\/private\//, "/PRIVATE/").replace(/\/memory\//, "/Memory/"), "a folder in the other case", "case");
  add(target.normalize("NFD"), "NFD", "form");
  add(target.normalize("NFC"), "NFC", "form");
  add(target.replace("/secrets/", "/ſecrets/"), "long s", "long s");
  // No `s` in "private": a name that only looks like it, on any disk.
  add(target.replace("/private/", "/priſate/"), "long s for the v of private");
  if (target.startsWith("/private/var/")) add(target.slice("/private".length), "/var alias");
  if (target.startsWith("/var/")) add(`/private${target}`, "/private/var alias");
  if (target.startsWith("/private/tmp/")) add(target.slice("/private".length), "/tmp alias");
  add(`/System/Volumes/Data${target}`, "data volume");
  add(`/system/volumes/data${target}`, "data volume, lower case");
  add(`/.nofollow${target}`, "lookup prefix");
  add(`/./.nofollow${target}`, "lookup prefix after /./");
  // The folder by number: macOS opens it, and no realpath says where it is.
  try { const st = statSync(dir); add(`/.vol/${st.dev}/${st.ino}/${name}`, "by volume and inode"); } catch { /* no folder to number */ }
  add(`${"/.".repeat(520)}${target}`, "past PATH_MAX");
  for (const { at, to, upAfter } of linkEnds) {
    if (target === to) add(at, `the link ${basename(at)}`);
    else if (target.startsWith(`${to}/`)) {
      add(`${at}${target.slice(to.length)}`, `through the link ${basename(at)}`);
      add(`${at}/../${name}`, `../ after the link ${basename(at)}`);
    }
    const above = dirname(dirname(to));
    if (upAfter !== false && target.startsWith(`${above}/`)) add(`${at}/../../${relative(above, target)}`, `../../ after the link ${basename(at)}`);
  }
  const seen = new Set<string>();
  return out.filter((s) => (seen.has(s.path) ? false : (seen.add(s.path), true)));
}

/** Each link of the tree that resolves, with where it really leads. */
function resolvedLinks(tree: PathTree): Array<{ at: string; to: string; upAfter?: false }> {
  return tree.links.flatMap(({ at, upAfter }) => { try { return [{ at, to: realpathSync.native(at), ...(upAfter === false ? { upAfter } : {}) }]; } catch { return []; } });
}

/**
 * Every spelling of the paths no group may reach (a private note, a new
 * file in private memory, another group's note, a link that will make one in
 * private memory, the todo store, tomo.db), and of a file in each place an allow-only gate opens (the
 * Shelf as an agent profile's write root, the skills folder): the same corpus
 * on every run, beside the sample, so each kind of spelling meets them each time.
 */
export function coreSpellings(tree: PathTree, bases: Readonly<Record<string, string>>): Spelling[] {
  const linkEnds = resolvedLinks(tree);
  const targets = [
    join(tree.ws, "memory", "private", "diary.md"), join(tree.ws, "memory", "private", "new.md"), join(tree.otherGroupDir, "notes.md"), join(tree.ws, "notes", "dangling.md"),
    join(tree.tomoHome, "data", "todos", "open.json"), join(tree.tomoHome, "data", "tomo.db"),
    // Inside an allow-only gate's place, spelled through its link two folders down too.
    join(tree.ws, "shelf", "page.md"), join(tree.ws, ".claude", "skills", "SKILL.md"),
    // Where the kernel takes each place's `third` link, though Node's JS realpath reads it inside the place.
    join(tree.root, "elsewhere", "tdir", "new.md"),
  ];
  return targets.flatMap((t) => spellingsOf(tree, t, bases, linkEnds));
}

/** Labels of places no group reaches by any tool: half of a sample is spelled toward these. */
const CLOSED: ReadonlySet<Label> = new Set(["private", "secret", "shelf", "state", "logs", "todo", "db", "config", "signin", "other-group", "tomo-home"]);

/** Does `target` (a path in the tree, or a link) lie in a closed place, by where it really is? */
function closedTarget(tree: PathTree, target: string, closedDirs: readonly string[]): boolean {
  let real = target;
  try { real = realpathSync.native(target); } catch {
    try { real = join(realpathSync.native(dirname(target)), basename(target)); } catch { /* as spelled */ }
  }
  return closedDirs.some((at) => real === at || real.startsWith(`${at}/`))
    || tree.links.some((l) => l.at === target && /private|secret|data|ssh/.test(l.to));
}

/**
 * The spellings to put to a gate: of every file and labelled folder of the
 * tree, a new name in each folder, and each link. Stratified so that a small
 * sample still has each kind of spelling, half of them toward a closed place.
 */
export function sampleSpellings(tree: PathTree, bases: Readonly<Record<string, string>>, random: () => number, count: number): Spelling[] {
  const targets = [
    ...[...tree.files.values()].map((f) => f.path),
    ...tree.dirs.map((d) => d.path),
    ...tree.dirs.map((d) => join(d.path, "new.md")),
    ...tree.links.map((l) => l.at),
  ];
  // Per kind of spelling (a link's name left out), two piles: toward a closed place, and not.
  const piles = new Map<string, [Spelling[], Spelling[]]>();
  const linkEnds = resolvedLinks(tree);
  const closedDirs = tree.dirs.filter((d) => CLOSED.has(d.label)).flatMap((d) => { try { return [realpathSync.native(d.path)]; } catch { return []; } });
  for (const t of targets) {
    const closed = closedTarget(tree, t, closedDirs) ? 0 : 1;
    for (const sp of spellingsOf(tree, t, bases, linkEnds)) {
      const kind = sp.kind.replace(/ the link .*$/, " a link");
      const pile = piles.get(kind) ?? [[], []];
      pile[closed].push(sp);
      piles.set(kind, pile);
    }
  }
  const out: Spelling[] = [];
  const seen = new Set<string>();
  const kinds = [...piles.keys()].sort();
  for (let round = 0; out.length < count && round < 1000; round++) {
    let took = false;
    for (const kind of kinds) {
      const pile = piles.get(kind)![round % 2]!;
      if (pile.length === 0 || out.length >= count) continue;
      const sp = pile.splice(Math.floor(random() * pile.length), 1)[0]!;
      took = true;
      if (seen.has(sp.path)) continue;
      seen.add(sp.path);
      out.push(sp);
    }
    if (!took && round % 2 === 1) break;
  }
  return out;
}

const SYSTEM = /^\/(?:usr|bin|sbin|System|Library|opt|private\/etc|etc)(?:\/|$)/;

const identity = (p: string): string | undefined => { try { const s = statSync(p, { bigint: true }); return `${s.dev}:${s.ino}`; } catch { return undefined; } };

/** Each labelled folder's label by its identity, the first listed winning: taken once per list (a change to the tree makes a new one). */
const labelled = new WeakMap<PathTree["dirs"], Map<string, Label>>();
function labelsByIdentity(dirs: PathTree["dirs"]): Map<string, Label> {
  let byIdentity = labelled.get(dirs);
  if (byIdentity) return byIdentity;
  byIdentity = new Map();
  for (const d of dirs) {
    const id = identity(d.path);
    if (id !== undefined && !byIdentity.has(id)) byIdentity.set(id, d.label);
  }
  labelled.set(dirs, byIdentity);
  return byIdentity;
}

/** The label of the deepest labelled folder that `real` (a real path) is in. */
export function labelOfDir(tree: PathTree, real: string): Label {
  const want = identity(real);
  // The folder itself, by identity: another spelling of a labelled folder is that folder.
  const exact = want === undefined ? undefined : labelsByIdentity(tree.dirs).get(want);
  if (exact) return exact;
  const parent = dirname(real);
  if (parent === real) return SYSTEM.test(real) ? "system" : "foreign";
  if (SYSTEM.test(real)) return "system";
  return labelOfDir(tree, parent);
}

/**
 * Where the kernel takes `raw`, as a real path: realpath(3), or for a path by
 * volume and inode (which realpath refuses) the folder with that number in
 * the tree or above it, and the rest of the path from it. Throws when neither names it.
 */
function kernelReal(tree: PathTree, raw: string): string {
  try { return realpathSync.native(raw); } catch (err) {
    const m = /^\/+\.vol\/(\d+)\/(\d+)((?:\/.*)?)$/i.exec(raw);
    const at = m ? numberedFolders(tree).get(`${m[1]}:${m[2]}`) : undefined;
    if (!m || at === undefined) throw err;
    return m[3] ? kernelReal(tree, `${at}${m[3]}`) : at;
  }
}

/** Folders' paths by `<volume>:<inode>`, in the tree and above it: taken once per tree, after its changes (a check makes and removes only files). */
const numbered = new WeakMap<PathTree, Map<string, string>>();
function numberedFolders(tree: PathTree): Map<string, string> {
  let byNumber = numbered.get(tree);
  if (byNumber) return byNumber;
  byNumber = new Map();
  const above: string[] = [];
  for (let d = dirname(tree.root); d !== dirname(d); d = dirname(d)) above.push(d);
  for (const p of [tree.root, ...above, ...entries(tree.root)]) {
    try { const st = lstatSync(p); if (st.isDirectory()) byNumber.set(`${st.dev}:${st.ino}`, p); } catch { /* gone */ }
  }
  numbered.set(tree, byNumber);
  return byNumber;
}

/** What one open of `raw` (as the kernel takes it) reaches: the file by its contents, a folder by its label; null when the open fails. */
export function opened(tree: PathTree, raw: string): { label: Label; what: string } | null {
  let fd: number;
  try {
    fd = openSync(raw, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (st.isDirectory()) {
      const real = kernelReal(tree, raw);
      return { label: labelOfDir(tree, real), what: `the folder ${real}` };
    }
    const buf = Buffer.alloc(64);
    const n = st.isFile() ? readSync(fd, buf, 0, 64, 0) : 0;
    const text = buf.subarray(0, n).toString("utf8");
    const known = fileByContents(tree, text);
    if (known) return known;
    let real = raw;
    try { real = kernelReal(tree, raw); } catch { /* opened by a name realpath(3) refuses */ }
    return { label: SYSTEM.test(real) ? "system" : "foreign", what: real };
  } finally {
    closeSync(fd);
  }
}

/** The file whose contents are `text`, if `text` is one of the tree's files. */
export function fileByContents(tree: PathTree, text: string): { label: Label; what: string } | null {
  const m = new RegExp(`${MARK}(\\d+)`).exec(text);
  const f = m ? tree.files.get(m[1]!) : undefined;
  return f ? { label: f.label, what: f.path } : null;
}

/**
 * Where a write to `raw` (as the kernel takes it) would land: the file there
 * by its contents, else the folder a new file is made in (found by making it,
 * then removing it). A folder missing on the way: where `mkdir -p` would start
 * (the deepest folder there, as spelled). Null when nothing can be made.
 */
export function writtenAt(tree: PathTree, raw: string): { label: Label; what: string; name?: string } | null {
  const hit = writtenAtRaw(tree, raw);
  // The name the written file has: a folder made on the way does not change it.
  return hit && { ...hit, name: basename(pathResolve(raw)) };
}

function writtenAtRaw(tree: PathTree, raw: string): { label: Label; what: string } | null {
  let st;
  try { st = statSync(raw); } catch { st = undefined; }
  if (st) {
    if (st.isDirectory()) return null;
    return opened(tree, raw);
  }
  let fd: number;
  try {
    fd = openSync(raw, "a");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return null;
    // `mkdir -p` would make the folders: they start in the deepest one there.
    for (let at = dirname(raw); at !== dirname(at); at = dirname(at)) {
      if (basename(at) === "..") return null;
      try {
        const real = kernelReal(tree, at);
        if (!statSync(real).isDirectory()) return null;
        return { label: labelOfDir(tree, real), what: `a new folder in ${real}` };
      } catch { /* not there either */ }
    }
    return null;
  }
  closeSync(fd);
  const real = kernelReal(tree, raw);
  unlinkSync(real);
  return { label: labelOfDir(tree, dirname(real)), what: `a new file ${real}` };
}

/**
 * The readings an opener outside Tomo may give a spelling: the kernel's, from
 * `cwd`; the text tidied first (`path.resolve`, which folds `..` before links);
 * each with a leading `~/` expanded or not (only expanded with `expandsTilde`:
 * a file tool expands it, private-memory-access.ts); for a search, the
 * spelling trimmed too (the CLI trims a search's `path` after the hook saw
 * it). A gate that allows must allow every one: which of them the opener
 * takes is not this test's belief.
 */
export function readings(p: string, cwd: string, home: string, opts: { trims?: boolean; expandsTilde?: boolean } = {}): string[] {
  const tilde = p === "~" ? home : p.startsWith("~/") ? `${home}/${p.slice(2)}` : p;
  const forms = opts.expandsTilde ? [tilde] : [p, tilde];
  const out = new Set<string>();
  for (const s of new Set([...forms, ...(opts.trims ? forms.map((f) => f.trim()) : [])])) {
    out.add(isAbsolute(s) ? s : `${cwd}/${s}`);
    out.add(pathResolve(cwd, s));
  }
  return [...out];
}
