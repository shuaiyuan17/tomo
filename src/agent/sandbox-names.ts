import { dirname } from "node:path";

/**
 * The write denies of a sandbox profile for many single files: the owner's
 * instruction files and every name one of them may import, there yet or not
 * (owner-instructions.ts). A few hundred cloned repositories bring thousands.
 *
 * One rule a name does not hold them. Measured on macOS 27: a profile whose
 * compiled regexes pass 65,535 bytes, or that has a string of 1,024 bytes, is
 * refused, and then no command runs at all; compiling time grows with the
 * square of the rules (1,500 take half a second, 4,000 three and a half). So
 * names are joined in alternations, sharing what they begin with, each regex
 * under the string limit.
 *
 * What is written is each name, each folder not there yet on the way to it, and
 * each folder that is there above it, itself: not made, changed, moved or
 * removed. A part that is there is matched as stored; one that is not, in any
 * case, as a case-insensitive disk opens it.
 *
 * When that is too much for a profile, the names are given up a step at a time,
 * each step refusing everything the one before does and more: first any name
 * at any folder of the same depth that names one (and no other folder), then
 * each part of a name cut to its first letters. Never fewer.
 */
export interface DeniedName {
  /** A folder that is there, as the kernel names it. */
  dir: string;
  /** What is denied below it: a name, or a path whose folders are not there yet. */
  below: string;
}

/** A path as regex pieces, one a character, so that paths beginning alike share them. */
type Word = readonly string[];

/** Bytes a profile string may have (1,023), less what is wrapped round an alternation. */
const MAX_REGEX_BYTES = 900;
/** Pieces in all the regexes: up to about 1.4 compiled bytes each (measured), so well under 65,535 with the profile's other rules. */
const MAX_PIECES = 30_000;
/** Regexes in all: about 100 ms to compile. */
const MAX_REGEXES = 250;
/** Letters kept of each part of a name, tried in turn. */
const CUTS = [Infinity, 8, 5, 3, 2, 1];
const REST_OF_NAME = "[^/]*";

export const exactRegex = (s: string) => s.replace(/[\\^$.|?*+()[\]{}"]/g, "\\$&");

const anyCaseLetters = new Map<string, string>();
/** One character in any case, as a regex. APFS opens `.mcp.json` by `.mcp.jſon` too. */
function anyCaseLetter(c: string): string {
  let out = anyCaseLetters.get(c);
  if (out === undefined) {
    const [lower, upper] = [c.toLowerCase(), c.toUpperCase()];
    out = lower === upper ? exactRegex(c)
      : /^[a-z]$/.test(lower) && lower !== "s" && lower !== "k" ? `[${lower}${upper}]`
      : `(${[...new Set([c, lower, upper, ...(lower === "s" ? ["\u017f"] : []), ...(lower === "k" ? ["\u212a"] : [])])].sort().join("|")})`;
    anyCaseLetters.set(c, out);
  }
  return out;
}

/** A file's name in any case, as a profile regex. */
export const anyCaseName = (name: string): string => [...name].map(anyCaseLetter).join("");

const exactWord = (path: string): string[] => [...path].map(exactRegex);
/** `path` in any case, each part cut to its first `cut` characters. */
const anyCaseWord = (path: string, cut: number): string[] => path.split("/").flatMap((part, i) => {
  const chars = [...part];
  return [...(i > 0 ? ["/"] : []), ...chars.slice(0, cut).map(anyCaseLetter), ...(chars.length > cut ? [REST_OF_NAME] : [])];
});

/** The names do not fit in this form. */
class TooMany extends Error {}

/** Regexes that together match exactly `words`, as many as one profile may have. */
class Regexes {
  private pieces = 0;
  private count = 0;

  /** `wrap` puts an alternation in its place. Sorted, so that halves share beginnings. */
  of(words: Iterable<Word>, wrap: (alternation: string) => string): string[] {
    const sorted = [...new Map([...words].map((word) => [word.join(""), word] as const))].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, word]) => word);
    return sorted.length === 0 ? [] : this.split(sorted, wrap);
  }

  private split(words: Word[], wrap: (alternation: string) => string): string[] {
    const cost = { pieces: 0 };
    const text = alternation(words, 0, cost);
    if (Buffer.byteLength(text) <= MAX_REGEX_BYTES) {
      this.pieces += cost.pieces;
      if (this.pieces > MAX_PIECES || ++this.count > MAX_REGEXES) throw new TooMany();
      return [`(regex #"${wrap(text)}")`];
    }
    if (words.length > 1) {
      const half = words.length >> 1;
      return [...this.split(words.slice(0, half), wrap), ...this.split(words.slice(half), wrap)];
    }
    // One path too long for a regex: everything that begins as it does.
    return this.split([[...words[0]!.slice(0, Math.floor(words[0]!.length * 0.8)).filter((piece) => piece !== ".*"), ".*"]], wrap);
  }
}

/** One regex for `words` (no two alike) from their piece `at` on, a common beginning written once. */
function alternation(words: Word[], at: number, cost: { pieces: number }): string {
  let common = "";
  for (;;) {
    const ends = words.some((word) => word.length === at);
    const next = new Map<string, Word[]>();
    for (const word of words) {
      if (word.length === at) continue;
      const alike = next.get(word[at]!);
      if (alike) alike.push(word);
      else next.set(word[at]!, [word]);
    }
    cost.pieces += next.size;
    if (next.size === 0) return common;
    if (next.size === 1 && !ends) {
      common += next.keys().next().value!;
      at++;
      continue;
    }
    const branches = [...next].map(([piece, rest]) => piece + alternation(rest, at + 1, cost)).join("|");
    return `${common}(${branches})${ends ? "?" : ""}`;
  }
}

/** `a/b/c` and what is on the way to it: `a`, `a/b`. */
function withFolders(path: string): string[] {
  const parts = path.split("/");
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

/** The names under one folder `base` (as the kernel names it): `names` by their folder below it. */
interface Area { base: string; names: Map<string, Set<string>> }

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir === "/" ? "/" : `${dir}/`);

/** The names by the outermost of `bases` their folder lies in, `/` for one in none: what is above a base, no group moves. */
function areas(names: readonly DeniedName[], bases: readonly string[]): Area[] {
  const out = new Map<string, Area>();
  const outermost = [...bases].sort((a, b) => a.length - b.length);
  for (const { dir, below } of names) {
    const base = outermost.find((at) => inside(dir, at)) ?? "/";
    let area = out.get(base);
    if (!area) out.set(base, area = { base, names: new Map() });
    const rel = dir.slice(base === "/" ? 0 : base.length).replace(/^\/$/, "");
    let here = area.names.get(rel);
    if (!here) area.names.set(rel, here = new Set());
    for (const path of withFolders(below)) here.add(path);
  }
  return [...out.values()];
}

/** `area`'s folders with names in them, and those above up to its base (`""`), as `/a/b`. */
function foldersOf(area: Area): Set<string> {
  const out = new Set<string>([""]);
  for (const rel of area.names.keys()) for (let at = rel; at !== "" && at !== "/" && !out.has(at); at = dirname(at)) out.add(at);
  return out;
}

/** How a regex for a path below `base` begins: its last part, the rule saying which folder it lies in. */
const start = (base: string) => base === "/" ? "^" : exactRegex(base.slice(base.lastIndexOf("/")));
const rule = (base: string, literal: (path: string) => string, filters: string[]) => `(deny file-write* (require-all (subpath ${literal(base)}) ${filters.join(" ")}))`;

/** Each name at its own folder, and those folders. */
function exactRules(area: Area, regexes: Regexes, literal: (path: string) => string): string[] {
  const words: Word[] = [...foldersOf(area)].map(exactWord);
  for (const [rel, names] of area.names) {
    const folder = exactWord(`${rel}/`);
    for (const name of names) words.push([...folder, ...anyCaseWord(name, Infinity)]);
  }
  return regexes.of(words, (alternation) => `${start(area.base)}${alternation}$`).map((regex) => rule(area.base, literal, [regex]));
}

/** Each name, its parts cut to `cut` letters, at every one of the folders as deep as its own; and those folders. */
function sharedRules(area: Area, cut: number, regexes: Regexes, literal: (path: string) => string): string[] {
  const depthOf = (rel: string) => rel.split("/").length - 1;
  const byDepth = new Map<number, { folders: string[]; names: Map<string, Word> }>();
  for (const rel of foldersOf(area)) {
    const depth = depthOf(rel);
    let at = byDepth.get(depth);
    if (!at) byDepth.set(depth, at = { folders: [], names: new Map([["", []]]) });
    at.folders.push(rel);
    for (const name of area.names.get(rel) ?? []) if (!at.names.has(name)) at.names.set(name, ["/", ...anyCaseWord(name, cut)]);
  }
  const any = (filters: string[]) => filters.length === 1 ? filters[0]! : `(require-any ${filters.join(" ")})`;
  return [...byDepth].map(([depth, { folders, names }]) => rule(area.base, literal, [
    any(regexes.of(folders.map(exactWord), (alternation) => `${start(area.base)}${alternation}(/|$)`)),
    any(regexes.of(names.values(), (alternation) => `${start(area.base)}${"/[^/]+".repeat(depth)}${alternation}$`)),
  ]));
}

/**
 * The rules denying every write of `names`, or null when no form of them fits a
 * profile. `bases`: the folders a group may write, which the rules name once.
 */
export function nameDenyRules(names: readonly DeniedName[], bases: readonly string[], literal: (path: string) => string): string[] | null {
  const parts = areas(names, bases);
  const forms = [
    (regexes: Regexes) => parts.flatMap((area) => exactRules(area, regexes, literal)),
    ...CUTS.map((cut) => (regexes: Regexes) => parts.flatMap((area) => sharedRules(area, cut, regexes, literal))),
  ];
  for (const form of forms) {
    try {
      return form(new Regexes());
    } catch (err) {
      if (!(err instanceof TooMany)) throw err;
    }
  }
  return null;
}
