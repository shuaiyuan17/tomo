// Bash write-verb and write-target parsing for the agent-profile guard: a text
// scan, not a shell. Not handled: expansion (a path through a variable, glob or
// braces is judged as written), `cd` on this general path, a relative `git -C`,
// and gaps in the verb list.
import { homedir } from "node:os";
import { isAbsolute, resolve as pathResolve } from "node:path";
import type { AgentProfile } from "../config/agent-profiles.js";
import { isInsideExact, pathCandidates, abs, isInside, realResolve, realDir, bashTokens, bothReadings } from "./permission-paths.js";

// Commands that write, matched by whole token anywhere in the command (`echo x
// | tee /etc/hosts`): tracking command position means parsing the shell, and
// over-refusing under `readonly` is the right way to be wrong. A path-qualified
// command (`/bin/rm`) matches by basename, in command position only. Not
// `kill`: a signal is no filesystem write.

/** Single-token commands that write. */
const WRITE_VERBS = new Set([
  "rm", "rmdir", "mv", "cp", "tee", "dd", "chmod", "chown", "ln", "mkdir",
  "touch", "truncate", "install", "brew", "launchctl", "unlink", "shred",
  "ditto", "chflags",
  // wget writes its download to disk with no flag asked for.
  "wget",
]);

/** A token a rule needs to see; a RegExp for flags with several spellings (`sed -i.bak`). */
type TokenMatch = string | RegExp;

/**
 * "All of these tokens are present ⇒ this command writes", in any position
 * (`git -C /repo push`, `xcrun simctl erase`), at the cost of over-matching
 * `git log --grep merge`.
 */
const WRITE_TOKEN_SETS: Array<{ label: string; tokens: TokenMatch[] }> = [
  { label: "git push", tokens: ["git", "push"] },
  { label: "git commit", tokens: ["git", "commit"] },
  { label: "git checkout", tokens: ["git", "checkout"] },
  { label: "git reset", tokens: ["git", "reset"] },
  { label: "git rebase", tokens: ["git", "rebase"] },
  { label: "git stash", tokens: ["git", "stash"] },
  { label: "git clean", tokens: ["git", "clean"] },
  { label: "git merge", tokens: ["git", "merge"] },
  { label: "git apply", tokens: ["git", "apply"] },
  { label: "git worktree remove", tokens: ["git", "worktree", "remove"] },
  { label: "git worktree prune", tokens: ["git", "worktree", "prune"] },
  { label: "git config --global", tokens: ["git", "config", "--global"] },
  { label: "git config --system", tokens: ["git", "config", "--system"] },
  { label: "npm install", tokens: ["npm", "install"] },
  { label: "npm publish", tokens: ["npm", "publish"] },
  { label: "npm ci", tokens: ["npm", "ci"] },
  { label: "defaults write", tokens: ["defaults", "write"] },
  // `xcrun simctl …` and a bare `simctl …` are the same command.
  { label: "simctl delete", tokens: ["simctl", "delete"] },
  { label: "simctl erase", tokens: ["simctl", "erase"] },
  { label: "simctl shutdown", tokens: ["simctl", "shutdown"] },
  { label: "simctl boot", tokens: ["simctl", "boot"] },
  { label: "xcodebuild clean", tokens: ["xcodebuild", "clean"] },
  { label: "swift package reset", tokens: ["swift", "package", "reset"] },
  { label: "swift package clean", tokens: ["swift", "package", "clean"] },
  { label: "find -delete", tokens: ["find", "-delete"] },
  // `-i`, `-i.bak`, `-i''` are all in-place edits.
  { label: "sed -i", tokens: ["sed", /^-i/] },
  { label: "perl -i", tokens: ["perl", /^-i/] },
  { label: "rsync --delete", tokens: ["rsync", /^--delete/] },
  { label: "curl -o", tokens: ["curl", /^(-[a-zA-Z]*[oO]|--output)$/] },
  { label: "gh pr merge", tokens: ["gh", "pr", "merge"] },
  { label: "gh pr close", tokens: ["gh", "pr", "close"] },
  { label: "xattr -w", tokens: ["xattr", "-w"] },
  { label: "xattr -d", tokens: ["xattr", "-d"] },
];

/**
 * Write verbs whose bare arguments are usually paths, resolved against the
 * workspace for the deny check (`rm -rf memory`); doing it for every verb would
 * deny `git commit -m memory`. A token with a `/` is resolved for every verb.
 */
const BARE_ARG_IS_PATH = new Set([
  "rm", "rmdir", "mv", "cp", "tee", "dd", "truncate", "shred", "unlink",
  "ditto", "chmod", "chown", "ln", "touch", "mkdir", "install", "chflags",
  "git clean", "git checkout", "git reset", "git apply",
  "xcodebuild clean", "swift package clean", "swift package reset",
  "find -delete", "sed -i", "perl -i", "rsync --delete", "curl -o",
]);

/** Tokens meaning "everything here": for the deny check, the inherited cwd. */
const CWD_TARGETS = new Set(["*", ".", "./", "*/", "*.*"]);

/** The parent directory: `rm -rf ..` takes the cwd with it. */
const PARENT_TARGETS = new Set(["..", "../"]);

/** Words that run the command after them. */
const PREFIXES: ReadonlySet<string> = new Set(["sudo", "command", "env", "nice", "nohup", "time", "exec", "xargs"]);

/**
 * Index of a segment's command word: past `VAR=value` and prefixes like
 * `sudo`/`xargs` (and their flags). A writer named elsewhere is an argument.
 */
export function commandWordIndex(tokens: string[]): number {
  let i = 0;
  for (let t = tokens[i]; t !== undefined; t = tokens[i]) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { i++; continue; }
    if (PREFIXES.has(t)) {
      i++;
      while (tokens[i]?.startsWith("-")) i++;
      continue;
    }
    return i;
  }
  return -1;
}

/**
 * The writer the command word at `at` is, if `writers` holds it, else null.
 * `sed` and `perl` count only with `-i`, as "sed -i" / "perl -i".
 */
export function writerAt(tokens: string[], at: number, writers: ReadonlySet<string>): string | null {
  const program = tokens[at];
  if (program === undefined) return null;
  const word = program.split("/").pop() ?? "";
  if (word === "sed" || word === "perl") return tokens.slice(at + 1).some((t) => /^-[a-zA-Z]*i/.test(t)) ? `${word} -i` : null;
  return writers.has(word) ? word : null;
}

/** Shell words that open a command list, so the command is the word after. */
const LIST_KEYWORDS: ReadonlySet<string> = new Set(["{", "!", "if", "then", "else", "elif", "do", "while", "until"]);

/** Does this name head an entry of the verb list (`rm`, or the `git` of `git push`)? */
function isWriteCommandName(name: string): boolean {
  return WRITE_VERBS.has(name) || WRITE_TOKEN_SETS.some(({ tokens }) => tokens[0] === name);
}

/**
 * Index of the command word when it is a write command given with a path
 * (`/bin/rm`), else -1. Matched by basename; not itself a place written.
 */
export function pathQualifiedVerbIndex(tokens: string[]): number {
  const start = tokens.findIndex((token) => !LIST_KEYWORDS.has(token));
  if (start === -1) return -1;
  const offset = commandWordIndex(tokens.slice(start));
  if (offset === -1) return -1;
  const word = tokens[start + offset];
  return word !== undefined && word.includes("/") && isWriteCommandName(word.slice(word.lastIndexOf("/") + 1)) ? start + offset : -1;
}

const basename = (word: string): string => word.slice(word.lastIndexOf("/") + 1);

/** `$(` and a backtick start a command too, so the scan for a command word restarts there. */
const withSubstitutionsSplit = (cmd: string): string => cmd.replace(/\$\(|`/g, "\n");

/**
 * The tokens, a path-qualified write command reduced to its basename (also a
 * quoted program path with a space, found in the quote-aware words).
 */
function verbTokens(cmd: string): string[] {
  return segmentSpans(withSubstitutionsSplit(cmd)).flatMap(({ segment, source }) => {
    const tokens = bashTokens(segment);
    const at = pathQualifiedVerbIndex(tokens);
    const program = tokens[at];
    if (program !== undefined) {
      tokens[at] = basename(program);
      return tokens;
    }
    const whole = operatorSplitWords(source);
    const wholeProgram = whole[pathQualifiedVerbIndex(whole)];
    return wholeProgram === undefined ? tokens : [basename(wholeProgram), ...tokens];
  });
}

/** The path-qualified write commands a segment runs, its own and each `$(…)`'s, as whole words. */
function programPaths(text: string): string[] {
  const programs: string[] = [];
  for (const part of segmentSpans(withSubstitutionsSplit(text))) {
    for (const words of [bashTokens(part.segment), operatorSplitWords(part.source)]) {
      const program = words[pathQualifiedVerbIndex(words)];
      if (program === undefined) continue;
      programs.push(program);
      break;
    }
  }
  return programs;
}

/**
 * A segment's flat tokens without the programs it runs (their pieces too, for a
 * path with a space); only the first occurrence goes: named again, it is an argument.
 */
function withoutProgramPaths(segment: string, tokens: string[], programs = programPaths(segment)): string[] {
  const out = [...tokens];
  for (const program of programs) {
    for (const piece of out.includes(program) ? [program] : bashTokens(program)) dropFirst(out, piece);
  }
  return out;
}

function dropFirst(words: string[], word: string): void {
  const at = words.indexOf(word);
  if (at !== -1) words.splice(at, 1);
}

/**
 * A segment's words for where it writes, without the programs it runs: `flat`
 * (the {@link bashTokens} cut, seeing inside a quoted command) and `whole` (the
 * quote-aware words `flat` lacks). `repoints`: where to look for `git -C`,
 * quote-aware first.
 */
export function segmentWords({ segment, source }: SegmentSpan): { flat: string[]; whole: string[]; repoints: [string[], string[]] } {
  const tokens = bashTokens(segment);
  const words = operatorSplitWords(source);
  const programs = programPaths(source);
  const args = [...words];
  for (const program of programs) dropFirst(args, program);
  return { flat: withoutProgramPaths(segment, tokens, programs), whole: wordsBeyond(args, tokens), repoints: [words, tokens] };
}

/**
 * Is `piece` what the flat cut left of `word`: its start, up to the first
 * space or operator? `/data/My` is that of `/data/My Docs/x`.
 */
export function isCutOf(piece: string, word: string): boolean {
  return word.length > piece.length && word.startsWith(piece) && /[\s;|&()<>]/.test(word.charAt(piece.length));
}

/** The first write verb this command names, or null. */
export function writeVerbIn(cmd: string): string | null {
  const tokens = verbTokens(cmd);
  const bare = tokens.find((token) => WRITE_VERBS.has(token));
  if (bare !== undefined) return bare;
  const rule = WRITE_TOKEN_SETS.find(({ tokens: needed }) => needed.every(
    (match) => tokens.some((token) => (typeof match === "string" ? token === match : match.test(token))),
  ));
  return rule ? rule.label : null;
}

/** A path a command is about to write to, with the phrasing its denial needs. */
interface WriteTarget {
  path: string;
  why: string;
}

/**
 * Everything this command may write to, for the `denyPaths` check only: the one
 * place relative tokens are judged, against the workspace a subagent inherits.
 */
export function writeTargets(cmd: string, verb: string | null, redirects: string[], cwd: string): WriteTarget[] {
  const targets: WriteTarget[] = redirects
    .filter((target) => !HARMLESS_REDIRECT_TARGET.test(target))
    .map((target) => ({ path: target, why: "the redirection target is" }));
  if (!verb) return targets;

  // Per segment: a whole-line scan would hold `rm -rf /tmp/scratch` to an
  // earlier `sed 's/^/  /'`, whose lone `/` is an ancestor of every denyPath.
  for (const span of segmentSpans(cmd)) {
    const segVerb = writeVerbIn(span.segment);
    if (!segVerb) continue;
    const segment = span.segment;
    const { flat, whole, repoints } = segmentWords(span);
    // A quoted `-C "/dir with space"` is one word; the flat tokens cut it short.
    const segCwd = repoints.map((words) => segmentCwd(words, cwd)).find((dir) => dir !== cwd) ?? cwd;
    const bareArePaths = BARE_ARG_IS_PATH.has(segVerb);
    for (const word of [...flat, ...whole]) {
      for (const token of pathCandidates(word)) {
        if (CWD_TARGETS.has(token)) {
          // `rm -rf *` names no path; the thing it destroys is the cwd.
          targets.push({ path: segCwd, why: `\`${segVerb}\` targets the working directory` });
          continue;
        }
        if (PARENT_TARGETS.has(token)) {
          targets.push({ path: pathResolve(segCwd, ".."), why: `\`${segVerb}\` targets the parent of the working directory` });
          continue;
        }
        if (token.includes("/") || token.startsWith("~") || bareArePaths) {
          targets.push({ path: isAbsoluteish(token) ? token : pathResolve(segCwd, token), why: `\`${segVerb}\` writes to` });
        }
      }
    }
  // Destroy the tree naming no path: both push the segment's (repointable) cwd.
    if (segVerb === "git clean" && /(^|\s)-[a-zA-Z]*[xf]/.test(segment)) {
      targets.push({ path: segCwd, why: "`git clean` targets the working directory" });
    }
    if (segVerb === "git reset" && /(^|\s)--(hard|merge)\b/.test(segment)) {
      targets.push({ path: segCwd, why: "`git reset --hard` discards the working directory" });
    }
  }
  return targets;
}

/** The command split at `;`, `|`, `&&`, `||` and newlines outside quotes. */
export function commandSegments(cmd: string): string[] {
  return segmentSpans(cmd).map(({ segment }) => segment);
}

/** Store guards follow simple cd commands and inspect nested commands as separate segments. */
export function* storeCommandSegments(command: string, cwd: string) {
  for (const segment of commandSegments(command.replace(/\$\(|`/g, "\n"))) {
    const tokens = bashTokens(segment);
    if (tokens[0] !== "cd") {
      yield { segment, tokens, cwd };
      continue;
    }
    const target = expandTilde(tokens[1] ?? "~");
    if (target !== "-") cwd = isAbsolute(target) ? target : pathResolve(cwd, target);
  }
}

/** One segment of a command: see {@link segmentSpans}. */
export interface SegmentSpan {
  segment: string;
  source: string;
}

/**
 * Each segment as {@link commandSegments} gives it (quoted operators blanked)
 * and as typed (`source`), for a quote-aware reading of its words.
 */
export function segmentSpans(cmd: string): SegmentSpan[] {
  // The mask blanks characters in place, so an index into it is an index into `cmd`.
  const masked = maskQuotedOperators(cmd);
  const spans: SegmentSpan[] = [];
  let from = 0;
  for (const cut of [...masked.matchAll(/\|\||&&|[;|\n]/g), null]) {
    const to = cut === null ? masked.length : cut.index;
    const segment = masked.slice(from, to).trim();
    if (segment.length > 0) spans.push({ segment, source: cmd.slice(from, to).trim() });
    if (cut !== null) from = cut.index + cut[0].length;
  }
  return spans;
}

/** The directory a git segment works in: `git -C <dir>` / `--work-tree=<dir>`, else `cwd`. */
export function segmentCwd(tokens: string[], cwd: string): string {
  for (const [i, token] of tokens.entries()) {
    const next = tokens[i + 1];
    if (token === "-C" && next !== undefined && isAbsoluteish(next)) return expandTilde(next);
    const workTree = /^--work-tree=(.+)$/.exec(token)?.[1];
    if (workTree !== undefined && isAbsoluteish(workTree)) return expandTilde(workTree);
  }
  return cwd;
}

/**
 * An output redirection operator up to its target: `>`, `>>`, `>|`, `>&`. A
 * leading fd number or `&` is not matched (`>a2>b` is two redirections). `>&`
 * then a number or `-` is an fd operation that writes no file
 * ({@link FD_OPERAND}); then anything else, a file.
 */
const REDIRECT_OPERATOR = />>?(?:(&)|\s*\|)?\s*/g;

/** What follows `>&` when it is a file-descriptor operation, not a file. */
const FD_OPERAND = /^(\d+-?|-)$/;

/** Characters that end an unquoted word, besides whitespace. */
const OPERATOR_CHARS = ";|&()<>";

/** Targets that write nowhere a policy cares about (else `/dev` in every writeRoots). */
export const HARMLESS_REDIRECT_TARGET = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/;

/**
 * Contains a `/`, `.` or `~`, or starts with a letter or `$` (`5` does not). A
 * cheap second guard behind {@link maskQuotedOperators}; no test depends on it alone.
 */
function looksLikeRedirectTarget(token: string): boolean {
  return /[/.~]/.test(token) || /^[A-Za-z$]/.test(token);
}

/**
 * Blank out shell operators inside quotes, keeping the text: `> "/tmp/out"`
 * keeps its target and `echo 'a > b'` has no redirection. Wrong for a quoted
 * sub-shell (`sh -c 'cat x > /etc/passwd'`): that needs a shell parser.
 */
function maskQuotedOperators(cmd: string): string {
  let out = "";
  let quote: string | null = null;
  for (const ch of cmd) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      out += "<>|&;".includes(ch) ? " " : ch;
      continue;
    }
    if (ch === "'" || ch === "\"") quote = ch;
    out += ch;
  }
  return out;
}

/**
 * `>` / `>>` / `>&` targets, each as the word the shell builds (`> "/a b/c"` is
 * `/a b/c`). Quoted operators are blanked and a target must look like a path
 * (`cmd 2>3` is no file). `anyQuoteState` reads every `>` as an operator, for a
 * piece cut where a quote may have been open.
 */
export function redirectTargets(cmd: string, anyQuoteState = false): string[] {
  const targets: string[] = [];
  // The mask blanks characters in place, so an index into it is an index into `cmd`.
  const syntax = anyQuoteState ? cmd : maskQuotedOperators(cmd);
  let from = 0;
  for (const match of syntax.matchAll(REDIRECT_OPERATOR)) {
    if (match.index < from) continue;
    const { word, end } = readWord(cmd, match.index + match[0].length, OPERATOR_CHARS);
    from = end;
    const isFile = match[1] === "&" ? !FD_OPERAND.test(word) : looksLikeRedirectTarget(word);
    if (word && isFile) targets.push(word);
  }
  return targets;
}

/**
 * Read one shell word from `start` up to unquoted whitespace or one of
 * `stopAt`, unquoted as the shell does (`'…'` literal, `"…"` with its four
 * backslash escapes, `a\ b` is `a b`). An unclosed quote quotes nothing; a
 * bare backtick is dropped, as in {@link bashTokens}.
 */
function readWord(text: string, start: number, stopAt: string): { word: string; end: number } {
  let word = "";
  let i = start;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (ch === "\\") {
      if (i + 1 < text.length) word += text[i + 1];
      i += 2;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      const close = closingQuote(text, i);
      if (close !== -1) {
        const inner = text.slice(i + 1, close);
        word += ch === "'" ? inner : inner.replace(/\\(["\\$`])/g, "$1");
        i = close + 1;
        continue;
      }
    }
    if (ch === "'" || ch === "\"" || ch === "`") {
      i++;
      continue;
    }
    if (/\s/.test(ch) || stopAt.includes(ch)) break;
    word += ch;
    i++;
  }
  return { word, end: i };
}

/** Index of the quote that closes the one at `open`, or -1. */
function closingQuote(text: string, open: number): number {
  const quote = text.charAt(open);
  for (let i = open + 1; i < text.length; i++) {
    if (quote === "\"" && text[i] === "\\") i++;
    else if (text[i] === quote) return i;
  }
  return -1;
}

/**
 * The words as the shell splits them (also at any unquoted `splitAt` char),
 * quotes removed: `"trip notes.md"` is one word. {@link bashTokens} is the flat cut.
 */
export function shellWords(text: string, splitAt = ""): string[] {
  const words: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (/\s/.test(ch) || splitAt.includes(ch)) {
      i++;
      continue;
    }
    const { word, end } = readWord(text, i, splitAt);
    words.push(word);
    i = end;
  }
  return words;
}

/** {@link shellWords} without redirections and their targets: the command and its arguments. */
export function argumentWords(segment: string): string[] {
  const words = shellWords(segment).values();
  const out: string[] = [];
  for (const w of words) {
    if (/^\d*(>>?|<<?-?)&(\d+|-)$/.test(w)) continue; // 2>&1: complete in itself
    if (/^\d*(>>?&?|<<?-?|&>>?)$/.test(w)) { words.next(); continue; } // its target is the next word
    if (/^\d*(>>?|<<?-?)/.test(w)) continue;
    out.push(w);
  }
  return out;
}

/** {@link shellWords}, split at the shell operators too — the cut {@link bashTokens} makes, minus the ones inside quotes. */
function operatorSplitWords(text: string): string[] {
  return shellWords(text, OPERATOR_CHARS).filter((word) => word.length > 0);
}

/**
 * The quote-aware words the flat tokens lack (a path with a quoted space).
 * Added, not swapped: the flat split sees inside `sh -c 'rm -rf /x'`.
 */
function wordsBeyond(whole: string[], tokens: string[]): string[] {
  const seen = new Set(tokens);
  return whole.filter((word) => !seen.has(word));
}

/** Absolute or `~`-rooted: the only shapes whose destination is knowable. */
export function isAbsoluteish(token: string): boolean {
  return token.startsWith("/") || token.startsWith("~");
}

/** Every path-ish part of every word in the command. */
function allPathCandidates(cmd: string): string[] {
  const out: string[] = [];
  const tokens = bashTokens(cmd);
  for (const word of [...tokens, ...wordsBeyond(operatorSplitWords(cmd), tokens)]) {
    for (const token of pathCandidates(word)) out.push(token);
  }
  return out;
}

/** Tokens naming a path, for the read fence: a deny, so relative ones resolve against the workspace. */
export function pathishTokens(cmd: string): string[] {
  return allPathCandidates(cmd).filter((token) => isAbsoluteish(token) || token.includes("/"));
}

/** Leading `~` / `~/`, which `path.resolve` does not expand. `~user` is left alone. */
export function expandTilde(p: string): string {
  if (p === "~") return homedir();
  // The rest attached verbatim, not `path.join`ed: joining folds `..` before
  // links are followed; `realResolve` resolves it in the kernel's order.
  if (!p.startsWith("~/")) return p;
  const rest = p.slice(2);
  return rest ? `${homedir().replace(/\/+$/, "")}/${rest}` : homedir();
}

/**
 * A configured root as written and as resolved: `/tmp` is `/private/tmp`, and
 * a root in one spelling never matches a path in the other (fails open).
 */
function rootSpellings(root: string, cwd: string, canonical = false): string[] {
  const real = realDir(root, cwd, canonical);
  return real !== null && real !== root ? [root, real] : [root];
}

/**
 * Does `p` land on or inside one of `roots`? A deny: folded, lexical and real
 * path both. `includeAncestors` (write side only) also matches an ancestor:
 * `rm -rf ~/Developer` destroys the denyPath `~/Developer/app`.
 */
export function landsIn(p: string, roots: string[], cwd: string, includeAncestors: boolean): boolean {
  if (roots.length === 0) return false;
  const expanded = expandTilde(p);
  const lexical = abs(expanded, cwd);
  const real = realResolve(expanded, cwd, true);
  // A program that trims the path and tidies `..` away before it opens the file lands here instead.
  const tidy = abs(expandTilde(p.trim()), cwd);
  const tidied = tidy === expanded ? real : realResolve(tidy, cwd, true);
  return roots.some((root) => rootSpellings(root, cwd, true).some((r) => {
    if (isInside(lexical, r) || (tidied !== null && isInside(tidied, r))) return true;
    if (real !== null && isInside(real, r)) return true;
    if (!includeAncestors) return false;
    return isInside(r, lexical) || (real !== null && isInside(r, real));
  }));
}

/**
 * Does `p` land in one of the profile's writeRoots? An allow: case-sensitive,
 * an unresolvable path is false, and both readings must land inside (the
 * kernel walks `link/..` from the link's target, the CLI's file tools tidy
 * it away first).
 */
export function landsInWriteRoot(p: string, profile: AgentProfile, cwd: string): boolean {
  return bothReadings(expandTilde(p), cwd).every((real) =>
    real !== null && profile.writeRoots.some((root) => rootSpellings(root, cwd).some((r) => isInsideExact(real, r))));
}
