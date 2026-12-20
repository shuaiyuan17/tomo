// Bash write-verb and write-target parsing for the agent-profile guard.
//
// This is policy, not a sandbox (see the header of agent-profile-guard.ts): a
// text scan of a command, not a shell.
//
// Known not handled: nothing is expanded, so a path spelled through an
// environment variable, a glob or braces is judged as written; `cd` is not
// followed on this general path; a relative `git -C` / `--work-tree` directory
// does not repoint a segment; and the verb list is a list, with gaps.
import { homedir } from "node:os";
import { isAbsolute, resolve as pathResolve } from "node:path";
import type { AgentProfile } from "../config/agent-profiles.js";
import { isInsideExact, pathCandidates, abs, isInside, realResolve, realDir, bashTokens } from "./permission-paths.js";

// The verb list: commands that write. Matched by whole token anywhere in the
// command, not in command position: `echo x | tee /etc/hosts` puts the write
// past a pipe, and tracking command position means parsing the shell. So a
// command merely mentioning one of these words is refused under `readonly`,
// the right direction to be wrong in.
//
// A command given with a path (`/bin/rm`, `./node_modules/.bin/x`) is matched
// by its basename, and only in command position, so an argument such as
// `/tmp/rm` stays a path.
//
// `kill`/`killall`/`pkill` are not here: a reviewer clears a hung simulator
// with them, and a signal is not a filesystem write.

/** Single-token commands that write. */
const WRITE_VERBS = new Set([
  "rm", "rmdir", "mv", "cp", "tee", "dd", "chmod", "chown", "ln", "mkdir",
  "touch", "truncate", "install", "brew", "launchctl", "unlink", "shred",
  "ditto", "chflags",
  // wget writes its download to disk with no flag asked for.
  "wget",
]);

/** A token a rule needs to see. A RegExp where the flag has spellings a literal
 *  compare misses (`sed -i.bak`, `sed -i''`). */
type TokenMatch = string | RegExp;

/**
 * Rules of the form "all of these tokens are present ⇒ this command writes".
 *
 * Adjacency is not required: `git -C /repo push` puts a flag between head and
 * subcommand, `xcrun simctl erase` puts another command in front, and
 * `curl -sSL -o out` separates the two by a cluster. (`git log $(git
 * merge-base main HEAD)` passes: `merge-base` is not `merge`.) The cost is
 * over-matching a command that merely names both tokens (`git log --grep
 * merge`), as with the single-token list.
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
 * Write verbs whose bare (separator-free) arguments are usually paths.
 *
 * Only these resolve a bare token against the workspace for the deny check;
 * doing it for every write verb would deny `git commit -m memory`. The
 * accidents this exists for (`rm -rf memory`, `rm -rf *`, `git clean -fdx`,
 * `rm -rf .`) are covered, and a token with a `/` is resolved for every write
 * verb regardless.
 */
const BARE_ARG_IS_PATH = new Set([
  "rm", "rmdir", "mv", "cp", "tee", "dd", "truncate", "shred", "unlink",
  "ditto", "chmod", "chown", "ln", "touch", "mkdir", "install", "chflags",
  "git clean", "git checkout", "git reset", "git apply",
  "xcodebuild clean", "swift package clean", "swift package reset",
  "find -delete", "sed -i", "perl -i", "rsync --delete", "curl -o",
]);

/** Tokens that mean "everything under the current directory". They name no
 *  path, so for the deny check they stand for the cwd the subagent inherited,
 *  the workspace. */
const CWD_TARGETS = new Set(["*", ".", "./", "*/", "*.*"]);

/** The directory above the current one. `rm -rf ..` removes the parent, which
 *  takes the cwd with it; `../x` needs no entry here, it resolves as a path. */
const PARENT_TARGETS = new Set(["..", "../"]);

/** Words that run the command after them. */
const PREFIXES: ReadonlySet<string> = new Set(["sudo", "command", "env", "nice", "nohup", "time", "exec", "xargs"]);

/**
 * Index of the word in command position of a segment: the first token, past
 * `VAR=value` assignments and prefixes like `sudo`/`xargs` (and their flags).
 * A writer named anywhere else (`grep 'rm' file`) is an argument.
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
 * Index of the segment's command word when it is a write command given with a
 * path (`/bin/rm`, `./bin/git`), else -1. That word names the program being
 * run: it is matched against the verb list by its basename, and it is not
 * itself a place the command writes.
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
 * The command's tokens, with a path-qualified write command reduced to its
 * basename. The command word is looked for in the flat tokens and, for a
 * quoted program path with a space in it (`"/opt/my tools/rm" x`), in the
 * quote-aware words, whose basename is then added.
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

/**
 * The path-qualified write commands a segment runs: its own, and the one of
 * each `$(…)` or backtick command inside it. Each is the word as the shell
 * builds it, so a quoted program path with a space in it comes back whole.
 */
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
 * A segment's flat tokens without the programs of {@link programPaths}: a
 * program's path is not a place the command writes. A program path with a
 * space in it sits in the flat tokens as its pieces, and those go. Only the
 * first occurrence goes: the same path named again is an argument.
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
 * A segment's words for a judgement of where it writes, read both ways and
 * without the programs it runs: `flat` is the {@link bashTokens} cut, which
 * sees inside a quoted command; `whole` is the quote-aware words the flat cut
 * does not already hold, read from the text as typed so that a quoted operator
 * stays in its word. `repoints` is the lists to look for `git -C` in, the
 * quote-aware one first.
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
 * Everything this command may write to, for the `denyPaths` check only.
 *
 * Relative tokens are included here and nowhere else: on the deny side they are
 * resolved against the workspace, the cwd a subagent without a worktree
 * inherits, which turns `rm -rf memory` from an agent that thought it was
 * elsewhere into a denial.
 */
export function writeTargets(cmd: string, verb: string | null, redirects: string[], cwd: string): WriteTarget[] {
  const targets: WriteTarget[] = redirects
    .filter((target) => !HARMLESS_REDIRECT_TARGET.test(target))
    .map((target) => ({ path: target, why: "the redirection target is" }));
  if (!verb) return targets;

  // Judged per segment: a verb's targets are the words of its own segment. A
  // whole-line scan would hold `rm -rf /tmp/scratch` to the tokens of
  // `xcodebuild … | sed 's/^/  /'` before it, and `sed`'s lone `/` is an
  // ancestor of every denyPath.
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
    // Two commands that destroy the tree while naming neither a path nor a `*`:
    // `git clean -fdx` and `git reset --hard` (every uncommitted change under
    // the cwd). Both push the segment's cwd, which `git -C <dir>` /
    // `--work-tree=<dir>` may repoint (segmentCwd), else the process cwd.
    if (segVerb === "git clean" && /(^|\s)-[a-zA-Z]*[xf]/.test(segment)) {
      targets.push({ path: segCwd, why: "`git clean` targets the working directory" });
    }
    if (segVerb === "git reset" && /(^|\s)--(hard|merge)\b/.test(segment)) {
      targets.push({ path: segCwd, why: "`git reset --hard` discards the working directory" });
    }
  }
  return targets;
}

/**
 * The command split at `;`, `|`, `&&`, `||` and newlines outside quotes
 * ({@link maskQuotedOperators} blanks those inside). Each piece is judged on
 * its own verb and words.
 */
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
 * Each segment twice: as {@link commandSegments} returns it, with the operators
 * inside quotes blanked, and as the same stretch of the command as typed
 * (`source`), which is what a quote-aware reading of its words needs.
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

/**
 * The directory a git segment operates in: `git -C <dir>` and
 * `--work-tree=<dir>` repoint it (a worktree agent's `git -C /tmp/wt commit`).
 * Without the flag, the process cwd.
 */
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
 * The operator of an output redirection, up to where its target starts: `>`,
 * `>>`, `>|` and `>&`. A file-descriptor number or an `&` in front (`2>`,
 * `&>`, `&>>`) is not part of the match: it changes nothing about where the
 * target is, and `>a2>b` is two redirections, not a `2>` to skip.
 *
 * `>&` is two things in the shell. Followed by a number or `-` it duplicates or
 * closes a file descriptor (`2>&1`, `>&2`, `>&-`, `>&2-`) and writes no file;
 * followed by anything else it sends stdout and stderr to that file, whatever
 * the name looks like (`>& _log`). See {@link FD_OPERAND}.
 */
const REDIRECT_OPERATOR = />>?(?:(&)|\s*\|)?\s*/g;

/** What follows `>&` when it is a file-descriptor operation, not a file. */
const FD_OPERAND = /^(\d+-?|-)$/;

/** Characters that end an unquoted word, besides whitespace. */
const OPERATOR_CHARS = ";|&()<>";

/** Redirection targets that write nowhere a policy cares about; without them
 *  `… > /dev/null` would need `/dev` in every writeRoots list. */
export const HARMLESS_REDIRECT_TARGET = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/;

/**
 * Contains a `/`, a `.` or a `~`, or starts with a letter or a `$`. `5` and
 * `3` do not; `out.log`, `/tmp/x`, `outlog` and `$OUT` do.
 *
 * Redundant with {@link maskQuotedOperators} and kept anyway: every
 * non-path-shaped target this rejects (`awk '$1 > 5'`, `cmd 2>3`) is either
 * inside quotes, where the mask blanked the operator, or relative, which the
 * allow side does not judge. A second, cheap guard on a regex over a shell
 * grammar; no test depends on it alone.
 */
function looksLikeRedirectTarget(token: string): boolean {
  return /[/.~]/.test(token) || /^[A-Za-z$]/.test(token);
}

/**
 * Blank out shell operators inside quotes, leaving the quoted text alone.
 *
 * Deleting the whole quoted run would lose `> "/tmp/out"`'s target; leaving it
 * untouched would read `echo 'a > b'`'s `>` as a redirection.
 *
 * Wrong for a quoted sub-shell: in `sh -c 'cat x > /etc/passwd'` the `>` is a
 * redirection, and telling it from `awk '$1 > 5' f` needs a shell parser
 * (limit 4 in the header of agent-profile-guard.ts).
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
 * `>` / `>>` / `>&` targets, each as the one word the shell builds: a quoted or
 * backslash-escaped space stays inside it (`> "/a b/c"` is `/a b/c`).
 *
 * Two guards, each stopping what the other lets through. Quoted regions have
 * their operators blanked, so `echo 'a > b'` and `awk '$1 > 5' f` carry no
 * redirection. And the target must look like a path, so `cmd 2>3` is not read
 * as a filename; after `>&` the shell's own rule decides instead.
 *
 * `anyQuoteState` skips the first guard and reads every `>` as an operator,
 * for a caller handing over a piece of a command cut where a quote may have
 * been open.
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
 * Read one shell word starting at `start`: up to unquoted whitespace or one of
 * `stopAt`, with the quoting removed the way the shell removes it. `'…'` is
 * literal, `"…"` keeps everything but a backslash in front of `"`, `\\`, `$`
 * or a backtick, and a backslash outside quotes keeps the next character
 * (`a\ b` is `a b`). A quote that never closes quotes nothing; a bare backtick
 * is dropped, as {@link bashTokens} drops it.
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
 * The words of a command as the shell splits them: at unquoted whitespace (and
 * at any unquoted character of `splitAt`), with the quotes removed, so
 * `"trip notes.md"` and `trip\ notes.md` are each one word. The one
 * quote-aware splitter; {@link bashTokens} is the flat one, which cuts at
 * every space and operator whether quoted or not.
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

/**
 * {@link shellWords} without the redirections (`>`, `>> f`, `>& f`, `2>&1`,
 * `<<EOF`) and their targets, which are judged on their own: what is left is
 * the command and its arguments.
 */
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
 * The quote-aware words (`whole`) the flat `tokens` do not already hold: a path
 * with a quoted or escaped space or operator, which the flat split cut in two.
 *
 * Added to the flat tokens, not swapped for them: the flat split sees inside a
 * quoted sub-shell (`sh -c 'rm -rf /x'`) and a quoted `$(…)`, which a
 * quote-aware split alone makes one opaque word.
 */
function wordsBeyond(whole: string[], tokens: string[]): string[] {
  const seen = new Set(tokens);
  return whole.filter((word) => !seen.has(word));
}

/** Absolute, or home-relative (absolute once the shell expands it): the only
 *  two shapes whose destination this code can know. */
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

/** Tokens that name a path relatively or absolutely, for the read fence: a
 *  deny rule, so it can afford to resolve a relative token against the
 *  workspace. */
export function pathishTokens(cmd: string): string[] {
  return allPathCandidates(cmd).filter((token) => isAbsoluteish(token) || token.includes("/"));
}

/** Leading `~` / `~/`, which the shell expands and `path.resolve` does not
 *  (`cat ~/.ssh/id_rsa` would resolve to `<cwd>/~/.ssh/id_rsa`). `~user` is
 *  left alone: nothing here produces it, and the raw-text pass still sees it. */
export function expandTilde(p: string): string {
  if (p === "~") return homedir();
  // The rest is attached as spelled, not through `path.join`, which collapses
  // `..` lexically before any symlink is followed: `~/link/../secret.png` with
  // `link -> memory/private/sub` is `~/secret.png` to join and
  // `memory/private/secret.png` to open(2). Kept verbatim, the callers'
  // `realResolve` resolves the `..` in the kernel's order.
  if (!p.startsWith("~/")) return p;
  const rest = p.slice(2);
  return rest ? `${homedir().replace(/\/+$/, "")}/${rest}` : homedir();
}

/**
 * Both spellings of a configured root: as the operator wrote it, and as the
 * kernel resolves it. `/tmp` is a symlink to `/private/tmp` on macOS and
 * `$TMPDIR` sits under `/var` (itself a link to `/private/var`), so a root
 * compared in one spelling against a path resolved in the other never matches,
 * which fails open on a deny list.
 */
function rootSpellings(root: string, cwd: string, canonical = false): string[] {
  const real = realDir(root, cwd, canonical);
  return real !== null && real !== root ? [root, real] : [root];
}

/**
 * Does `p` land on or inside one of `roots`?
 *
 * A deny predicate, so it uses the case-folded {@link isInside} and tests both
 * the lexical path and the real one: a symlink into `~/.ssh` is denied though
 * the path does not spell it, and an unresolvable path is still judged on its
 * lexical form.
 *
 * `includeAncestors` adds containment the other way round, for the write side
 * only: `rm -rf ~/Developer` destroys the denyPath `~/Developer/app`; a `cat`
 * of an ancestor does not.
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
 * Does `p` land on or inside one of the profile's writeRoots?
 *
 * An allow predicate, so it uses the case-sensitive {@link isInsideExact} and
 * an unresolvable path answers false (as the `.claude/skills/` re-allow in
 * `skills-guard.ts` does): a miss here costs a denial, an over-match hands out
 * a write. Folding case would accept spellings that are different directories
 * on a case-sensitive volume.
 */
export function landsInWriteRoot(p: string, profile: AgentProfile, cwd: string): boolean {
  const real = realResolve(expandTilde(p), cwd);
  if (real === null) return false;
  return profile.writeRoots.some((root) => rootSpellings(root, cwd).some((r) => isInsideExact(real, r)));
}
