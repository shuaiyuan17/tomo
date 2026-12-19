// Bash write-verb and write-target parsing for the agent-profile guard (moved from permissions.ts).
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
import { type AgentProfile } from "../config.js";
import { isInsideExact, pathCandidates, abs, isInside, realResolve, realDir, bashTokens } from "./permission-paths.js";

// ---------------------------------------------------------------------------
// The verb list.
//
// Every entry is a command that WRITES. It is long, it is still incomplete, and
// it is matched by whole TOKEN anywhere in the command rather than in command
// position — `echo x | tee /etc/hosts` puts the write on the far side of a
// pipe, and tracking command position means parsing the shell. The cost is that
// a command merely mentioning one of these words is refused under `readonly`;
// on a mode whose whole promise is "this agent does not write", that is the
// right direction to be wrong in.
//
// A command given WITH A PATH (`/bin/rm`, `./node_modules/.bin/x`) is matched
// by its basename, and that one does look at command position: only the word a
// segment runs is reduced, so an argument such as `/tmp/rm` stays a path.
//
// `kill`/`killall`/`pkill` are NOT here. They are how a reviewer clears a hung
// simulator, and a signal is not a filesystem write.
// ---------------------------------------------------------------------------

/** Single-token commands that write. */
const WRITE_VERBS = new Set([
  "rm", "rmdir", "mv", "cp", "tee", "dd", "chmod", "chown", "ln", "mkdir",
  "touch", "truncate", "install", "brew", "launchctl", "unlink", "shred",
  "ditto", "chflags",
  // wget writes its download to disk with no flag asked for.
  "wget",
]);

/** A token this rule needs to see. A RegExp where the flag has spellings that
 *  a literal compare misses — `sed -i.bak`, `sed -i''`. */
type TokenMatch = string | RegExp;

/**
 * Rules of the form "all of these tokens are present ⇒ this command writes".
 *
 * ADJACENCY IS NOT REQUIRED, deliberately: `git -C /repo push` puts a flag
 * between head and subcommand, `xcrun simctl erase` puts another command in
 * front, and `curl -sSL -o out` separates the two by a cluster. That is also
 * why `git log $(git merge-base main HEAD)` survives — `git` is present, but
 * `merge-base` is not `merge`.
 *
 * The cost is over-matching on a command that merely names both tokens
 * (`git log --grep merge`). Same call as the single-token list above.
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
 * Write verbs whose BARE (separator-free) arguments are usually paths.
 *
 * Only these resolve a bare token against the workspace for the deny check.
 * The alternative — resolving bare tokens for EVERY write verb — denies
 * `git commit -m memory`, because `memory` is then a path that lands on a
 * denyPath. The four accidents this rule exists for (`rm -rf memory`,
 * `rm -rf *`, `git clean -fdx`, `rm -rf .`) are all in here, and a token with
 * a `/` in it is resolved for every write verb regardless.
 */
const BARE_ARG_IS_PATH = new Set([
  "rm", "rmdir", "mv", "cp", "tee", "dd", "truncate", "shred", "unlink",
  "ditto", "chmod", "chown", "ln", "touch", "mkdir", "install", "chflags",
  "git clean", "git checkout", "git reset", "git apply",
  "xcodebuild clean", "swift package clean", "swift package reset",
  "find -delete", "sed -i", "perl -i", "rsync --delete", "curl -o",
]);

/** Tokens that mean "everything under the current directory". As the target of
 *  a write verb they are the most destructive thing a confused agent types, and
 *  they name no path at all — so for the deny check they stand in for the cwd
 *  the subagent inherited, which is the workspace. */
const CWD_TARGETS = new Set(["*", ".", "./", "*/", "*.*"]);

/** The directory ABOVE the current one. `rm -rf ..` removes the parent, which
 *  takes the cwd with it; `../x` needs no entry here, it resolves as a path. */
const PARENT_TARGETS = new Set(["..", "../"]);

/** Words that run the command after them. */
const PREFIXES: ReadonlySet<string> = new Set(["sudo", "command", "env", "nice", "nohup", "time", "exec", "xargs"]);

/**
 * Index of the word in COMMAND POSITION of a segment: the first token, past
 * `VAR=value` assignments and prefixes like `sudo`/`xargs` (and their flags).
 * A writer named anywhere else — `grep 'rm' file`, a commit message — is an
 * argument, not a command.
 */
export function commandWordIndex(tokens: string[]): number {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { i++; continue; }
    if (PREFIXES.has(t)) {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) i++;
      continue;
    }
    return i;
  }
  return -1;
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
  let start = 0;
  while (start < tokens.length && LIST_KEYWORDS.has(tokens[start])) start++;
  const offset = commandWordIndex(tokens.slice(start));
  if (offset === -1) return -1;
  const word = tokens[start + offset];
  return word.includes("/") && isWriteCommandName(word.slice(word.lastIndexOf("/") + 1)) ? start + offset : -1;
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
    if (at !== -1) {
      tokens[at] = basename(tokens[at]);
      return tokens;
    }
    const whole = operatorSplitWords(source);
    const wholeAt = pathQualifiedVerbIndex(whole);
    return wholeAt === -1 ? tokens : [basename(whole[wholeAt]), ...tokens];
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
      const at = pathQualifiedVerbIndex(words);
      if (at === -1) continue;
      programs.push(words[at]);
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
export function withoutProgramPaths(segment: string, tokens: string[], programs = programPaths(segment)): string[] {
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
export function segmentWords({ segment, source }: SegmentSpan): { flat: string[]; whole: string[]; repoints: string[][] } {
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
  return word.length > piece.length && word.startsWith(piece) && /[\s;|&()<>]/.test(word[piece.length]);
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

/** A path a command is about to WRITE to, with the phrasing its denial needs. */
interface WriteTarget {
  path: string;
  why: string;
}

/**
 * Everything this command may write to, for the `denyPaths` check only.
 *
 * Relative tokens are included HERE and nowhere else: on the deny side they are
 * resolved against the workspace, which is the cwd a subagent inherits when it
 * has no worktree of its own, and that is what turns `rm -rf memory` — typed by
 * an agent that thought it was somewhere else — into a denial instead of a
 * restore-from-backup.
 */
export function writeTargets(cmd: string, verb: string | null, redirects: string[], cwd: string): WriteTarget[] {
  const targets: WriteTarget[] = redirects
    .filter((target) => !HARMLESS_REDIRECT_TARGET.test(target))
    .map((target) => ({ path: target, why: "the redirection target is" }));
  if (!verb) return targets;

  // Judged PER SEGMENT. The whole-line scan held `rm -rf /tmp/scratch` to every
  // token of `xcodebuild … | sed 's/^/  /'` before it — and `sed`'s lone `/`
  // is an ancestor of every denyPath, so the compound was refused as "`rm`
  // writes to `/`". A verb's targets are the words of its own segment.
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
    // Two commands that destroy the tree while naming neither a path nor a `*`.
    // `git reset --hard` is the twin of `git clean -fdx`: it throws away every
    // uncommitted change under the cwd, which for a subagent that never moved
    // is the workspace. Both push the segment's cwd — which `git -C <dir>` /
    // `--work-tree=<dir>` may have repointed (segmentCwd); without that flag
    // they push the process cwd, which is the conservative direction.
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
 * The command split at `;`, `|`, `&&`, `||` and newlines — outside quotes,
 * since `maskQuotedOperators` has already blanked the operators inside them.
 * Each piece is judged on its own verb and its own words.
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
 * The directory a git segment actually operates in: `git -C <dir>` and
 * `--work-tree=<dir>` repoint it, and a worktree agent lives in exactly that
 * shape (`git -C /tmp/wt commit`). Without the flag, the process cwd.
 */
export function segmentCwd(tokens: string[], cwd: string): string {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === "-C" && tokens[i + 1] !== undefined && isAbsoluteish(tokens[i + 1])) {
      return expandTilde(tokens[i + 1]);
    }
    const wt = /^--work-tree=(.+)$/.exec(tokens[i]);
    if (wt && isAbsoluteish(wt[1])) return expandTilde(wt[1]);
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
 * followed by anything else it sends stdout and stderr to that FILE, whatever
 * the name looks like (`>& _log`). See {@link FD_OPERAND}.
 */
const REDIRECT_OPERATOR = />>?(?:(&)|\s*\|)?\s*/g;

/** What follows `>&` when it is a file-descriptor operation, not a file. */
const FD_OPERAND = /^(\d+-?|-)$/;

/** Characters that end an unquoted word, besides whitespace. */
const OPERATOR_CHARS = ";|&()<>";

/** Redirection targets that write nowhere a policy can care about. Without
 *  these, `… > /dev/null` — the most common redirection there is — would need
 *  `/dev` in every writeRoots list. */
export const HARMLESS_REDIRECT_TARGET = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/;

/**
 * Contains a `/`, a `.` or a `~`, or starts with a letter or a `$`. `5` and
 * `3` do not; `out.log`, `/tmp/x`, `outlog` and `$OUT` do.
 *
 * REDUNDANT WITH {@link maskQuotedOperators}, AND KEPT ANYWAY. Every
 * non-path-shaped target this rejects (`awk '$1 > 5'`, `cmd 2>3`) is either
 * already inside quotes, where the mask has blanked the operator, or relative,
 * where the allow side declines to judge it. There is no test that goes red on
 * this line alone, and that is the honest status of it: a second, cheap guard
 * on a parse that is a regex over a shell grammar, not a parser.
 */
function looksLikeRedirectTarget(token: string): boolean {
  return /[/.~]/.test(token) || /^[A-Za-z$]/.test(token);
}

/**
 * Blank out shell OPERATORS that sit inside quotes, leaving the quoted text
 * itself alone.
 *
 * Deleting the whole quoted run would lose `> "/tmp/out"`'s target; leaving the
 * run untouched keeps `echo 'a > b'`'s `>` as a redirection. Blanking only the
 * operator characters is the one option that gets both of those right.
 *
 * AND IT IS WRONG FOR A QUOTED SUB-SHELL, WHICH IS THE SAME BYTES.
 * `sh -c 'cat x > /etc/passwd'` is a quoted run containing a `>` that IS a
 * redirection, and this blanks it. There is no way to tell that from
 * `awk '$1 > 5' f` without knowing that `sh -c` re-parses its argument as a
 * command — a shell parser, which is the thing this file exists to avoid
 * needing. Recorded as limit 4 in the header rather than papered over: it is
 * the `$(…)` hole wearing different clothes, and it belongs to the sandbox
 * that does not exist yet.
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
 * Two guards, because each lets through what the other stops. QUOTED regions
 * have their operators blanked, so `echo 'a > b'` and `awk '$1 > 5' f` carry no
 * redirection — the `>` is data, not syntax. And the target must LOOK like a
 * path, which stops `cmd 2>3` and any other numeric target from being read as
 * a filename; after `>&` the shell's own rule decides instead.
 *
 * `anyQuoteState` skips the first guard and reads every `>` as an operator. It
 * is for a caller that hands over a PIECE of a command, cut where a quote may
 * have been open, so the quotes in it no longer pair up.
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
    const ch = text[i];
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
  const quote = text[open];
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
    if (/\s/.test(text[i]) || splitAt.includes(text[i])) {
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
  const words = shellWords(segment);
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (/^\d*(>>?|<<?-?)&(\d+|-)$/.test(w)) continue; // 2>&1: complete in itself
    if (/^\d*(>>?&?|<<?-?|&>>?)$/.test(w)) { i++; continue; } // its target is the next word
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
 * ADDED to the flat tokens, not swapped for them. The flat split is what sees
 * inside a quoted sub-shell (`sh -c 'rm -rf /x'`) and a quoted `$(…)`; a
 * quote-aware split alone would make each of those one opaque word.
 */
function wordsBeyond(whole: string[], tokens: string[]): string[] {
  const seen = new Set(tokens);
  return whole.filter((word) => !seen.has(word));
}

/** Absolute, or home-relative and therefore absolute once the shell expands it
 *  — the only two shapes whose destination this code can know. */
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

/** Tokens that name a path relatively or absolutely — used by the read fence,
 *  which is a deny rule and can afford to resolve a relative token against the
 *  workspace. */
export function pathishTokens(cmd: string): string[] {
  return allPathCandidates(cmd).filter((token) => isAbsoluteish(token) || token.includes("/"));
}

/** Leading `~` / `~/`, which the shell expands and `path.resolve` does not —
 *  without this, `cat ~/.ssh/id_rsa` resolves to `<cwd>/~/.ssh/id_rsa` and
 *  misses a `~/.ssh` entry entirely. `~user` is left alone: it is not a form
 *  anything here produces, and the raw-text pass still sees it. */
export function expandTilde(p: string): string {
  if (p === "~") return homedir();
  // The rest is attached AS SPELLED, not through `path.join`: join collapses
  // `..` lexically, before any symlink is followed, and the kernel does the
  // opposite. `~/link/../secret.png` with `link -> memory/private/sub` is
  // `~/secret.png` to join and `memory/private/secret.png` to open(2). Kept
  // verbatim, the callers' real-path walk (`realResolve`) sees the `..` and
  // resolves it in the kernel's order, and their lexical pass collapses it
  // as before.
  if (!p.startsWith("~/")) return p;
  const rest = p.slice(2);
  return rest ? `${homedir().replace(/\/+$/, "")}/${rest}` : homedir();
}

/**
 * Both spellings of a configured root: as the operator wrote it, and as the
 * kernel resolves it. `/tmp` is a symlink to `/private/tmp` on macOS and
 * `$TMPDIR` sits under `/var` (itself a link to `/private/var`), so a root
 * compared in one spelling against a path resolved in the other never matches
 * — which fails OPEN on a writeRoot and fails open on a deny list too.
 */
function rootSpellings(root: string, cwd: string, canonical = false): string[] {
  const real = realDir(root, cwd, canonical);
  return real !== null && real !== root ? [root, real] : [root];
}

/**
 * Does `p` land on or inside one of `roots`?
 *
 * A DENY predicate, so it uses the case-folded {@link isInside} and tests both
 * the lexical path and the real one: a symlink into `~/.ssh` is denied even
 * though nothing in the path spells it, and a path that cannot be resolved at
 * all is still judged on its lexical form rather than passing for free.
 *
 * `includeAncestors` adds the containment the other way round, and it belongs
 * only on the WRITE side. `rm -rf ~/Developer` is not "inside" the denyPath
 * `~/Developer/bloom`, and it destroys it anyway; a `cat` of an ancestor
 * directory does nothing of the kind.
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
 * An ALLOW predicate, so it uses the case-SENSITIVE {@link isInsideExact} and
 * an unresolvable path answers false — the same conservative fold the
 * `.claude/skills/` re-allow in `skills-guard.ts` makes, and for the same
 * reason: a comparison that fails here costs a denial, while one that
 * over-matches hands out a write. Folding the case here would accept
 * `<root>/../OTHER` spellings on a case-sensitive volume that are genuinely
 * different directories.
 */
export function landsInWriteRoot(p: string, profile: AgentProfile, cwd: string): boolean {
  const real = realResolve(expandTilde(p), cwd);
  if (real === null) return false;
  return profile.writeRoots.some((root) => rootSpellings(root, cwd).some((r) => isInsideExact(real, r)));
}
