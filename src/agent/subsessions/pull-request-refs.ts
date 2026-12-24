/**
 * Which GitHub PRs and GitLab MRs a task opened itself: its own shell call
 * (subagents' included) must run `gh pr create` or `glab mr create` and print
 * the link; a link anywhere else never counts. Biased to miss rather than
 * misattribute: anything ambiguous gives nothing, and results are checked
 * against creation time (pull-request-watch.ts), with `unsure` ones (another
 * command could have printed it) hidden until then. Pure.
 */
import { OPENED_PULL_REQUESTS_KEEP, type SubsessionRecord } from "./types.js";

export type PullRequestProvider = "github" | "gitlab";

export interface PullRequestRef {
  /** The canonical link, rebuilt from its parts. */
  url: string;
  provider: PullRequestProvider;
  host: string;
  /** GitHub: owner/repo. GitLab: the project's full path, groups included. */
  project: string;
  number: number;
}

const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const NAME = /^(?!\.{1,2}$)[A-Za-z0-9_.][A-Za-z0-9_.-]{0,254}$/;
/** GraphQL's Int, which both APIs take the number as (or compare it with). */
const MAX_NUMBER = 2_147_483_647;

/** A pull or merge request's own page link (https, plain host, no query or fragment, nothing after the number), or undefined. */
export function parsePullRequestUrl(text: string): PullRequestRef | undefined {
  if (text.length > 1000) return undefined;
  const [, rawHost, path, kind, digits] = /^https:\/\/([^/?#@:\\\s]+)\/([^?#\\\s%]+?)\/(pull|-\/merge_requests)\/([1-9]\d{0,9})$/.exec(text) ?? [];
  if (!rawHost || !path || !kind || !digits) return undefined;
  const host = rawHost.toLowerCase();
  const names = path.split("/");
  const number = Number(digits);
  const provider: PullRequestProvider = kind === "pull" ? "github" : "gitlab";
  if (!HOST.test(host) || number > MAX_NUMBER || !names.every((name) => NAME.test(name))) return undefined;
  // GitLab projects sit under one or more groups (20 levels at most), GitHub's under one owner.
  if (provider === "github" ? names.length !== 2 : names.length < 2 || names.length > 21) return undefined;
  const project = names.join("/");
  return { url: `https://${host}/${project}/${kind}/${number}`, provider, host, project, number };
}

/** Two links to the same request (GitHub and GitLab paths are case-insensitive). */
export const pullRequestKey = (url: string): string => url.toLowerCase();

// ---------------------------------------------------------------- the command

/** A link one call printed; `unsure`: another command of that call may have printed it. */
export type OpenedPullRequest = PullRequestRef & { unsure?: true };

/** Words of one simple command, quotes removed. */
type Words = string[];
/** Stands among a command's words for "it reads a file, or a heredoc with something expanded in it". */
const READS_FILE = "\0<";

/**
 * The simple commands a shell line runs, substitutions and subshells
 * included. Not a shell: only quotes, comments, heredocs and redirections are
 * told apart; scripts, `eval`, `bash -c`, aliases are missed on purpose.
 */
function simpleCommands(source: string): Words[] {
  const line = new ShellLine(source);
  line.list(undefined, 0);
  return line.commands;
}

/** The command one `list` is reading: its words so far, the word in progress, and what is pending for them. */
class CommandWords {
  private words: Words = [];
  private word: string | undefined;
  /** The next word is a redirection's target, not an argument. */
  private redirect = false;
  /** Heredocs this line opened, read from the next line on. */
  private readonly heredocs: Array<{ tag: string; tabs: boolean; words: Words }> = [];
  /** The next word is a heredoc's tag. */
  private heredocTag: { tabs: boolean } | undefined;

  constructor(private readonly out: Words[]) {}

  /** A word is in progress. */
  inWord(): boolean {
    return this.word !== undefined;
  }

  /** The heredocs this line opened, handed over once. */
  takeHeredocs(): Array<{ tag: string; tabs: boolean; words: Words }> {
    return this.heredocs.splice(0);
  }

  /** A word in progress that is only digits is a redirection's descriptor (`2>`), not a word. */
  dropDescriptor(): void {
    if (this.word !== undefined && /^\d+$/.test(this.word)) this.word = undefined;
  }

  /** A process substitution stands as a word of its own. */
  substituted(): void {
    this.word = "\0";
  }

  /** The next word is a heredoc's tag. */
  expectHeredocTag(tabs: boolean): void {
    this.heredocTag = { tabs };
  }

  /** The command reads a file it is not named as an argument. */
  readsFile(): void {
    this.words.push(READS_FILE);
  }

  /** The next word is a redirection's target. */
  expectRedirectTarget(): void {
    this.redirect = true;
  }

  /** Start a word, empty, unless one is in progress (`''` is a word). */
  startWord(): void {
    this.word ??= "";
  }

  append(text: string): void {
    this.word = (this.word ?? "") + text;
  }

  endWord(): void {
    if (this.word === undefined) return;
    if (this.heredocTag) { this.heredocs.push({ tag: this.word, tabs: this.heredocTag.tabs, words: this.words }); this.heredocTag = undefined; }
    else if (this.redirect) this.redirect = false;
    else this.words.push(this.word);
    this.word = undefined;
  }

  endCommand(): void {
    this.endWord();
    this.redirect = false;
    if (this.words.length) this.out.push(this.words);
    this.words = [];
  }
}

/** One reading of a shell line: `i` is where it is, `commands` what it found. Substitutions nest at most 20 deep. */
class ShellLine {
  readonly commands: Words[] = [];
  private i = 0;

  constructor(private readonly source: string) {}

  /** Reads commands until `end` (or the end of the text). */
  list(end: ")" | "`" | undefined, depth: number): void {
    const source = this.source;
    const cmd = new CommandWords(this.commands);
    while (this.i < source.length) {
      const c = source.charAt(this.i);
      if (c === end) { this.i++; cmd.endCommand(); return; }
      if (c === "\\") this.escaped(cmd);
      else if (c === "'") this.singleQuoted(cmd);
      else if (c === "$" && source[this.i + 1] === "'") this.ansiQuoted(cmd);
      else if (c === '"') this.doubleQuoted(cmd, end, depth);
      else if (c === "$") this.dollar(cmd, depth);
      else if (c === "`" && depth < 20) this.substitution(cmd, "`", 1, depth);
      else if (c === "#" && !cmd.inWord()) this.comment();
      else if (c === "\n") this.newline(cmd);
      else if (c === " " || c === "\t" || c === "\r") { cmd.endWord(); this.i++; }
      else if (c === "<" || c === ">" || (c === "&" && source[this.i + 1] === ">")) this.redirection(cmd, c, depth);
      else if (";&|()".includes(c)) { cmd.endCommand(); this.i++; }
      else { cmd.append(c); this.i++; }
    }
    cmd.endCommand();
  }

  /** `\x` at i: x itself; a backslash before a newline joins the lines. */
  private escaped(cmd: CommandWords): void {
    const next = this.source[this.i + 1];
    if (next !== "\n") cmd.append(next ?? "");
    this.i += 2;
  }

  /** `'…'` at i, to its close or the end of the text. */
  private singleQuoted(cmd: CommandWords): void {
    const close = this.source.indexOf("'", this.i + 1);
    cmd.append(this.source.slice(this.i + 1, close < 0 ? undefined : close));
    this.i = close < 0 ? this.source.length : close + 1;
  }

  /** `$'…'` at i: a backslash keeps the character after it. */
  private ansiQuoted(cmd: CommandWords): void {
    const source = this.source;
    this.i += 2;
    cmd.startWord();
    while (this.i < source.length && source[this.i] !== "'") { if (source[this.i] === "\\") this.i++; cmd.append(source[this.i] ?? ""); this.i++; }
    this.i++;
  }

  /** `"…"` at i: escapes, `$` and backticks work inside (a backtick only outside backticks). */
  private doubleQuoted(cmd: CommandWords, end: ")" | "`" | undefined, depth: number): void {
    const source = this.source;
    this.i++;
    cmd.startWord();
    while (this.i < source.length && source[this.i] !== '"') {
      if (source[this.i] === "\\") { cmd.append(source[this.i + 1] ?? ""); this.i += 2; }
      else if (source[this.i] === "$") this.dollar(cmd, depth);
      else if (source[this.i] === "`" && end !== "`" && depth < 20) this.substitution(cmd, "`", 1, depth);
      else { cmd.append(source.charAt(this.i)); this.i++; }
    }
    this.i++;
  }

  /** `$(`, `${`, `$'…'` or a plain `$`, at i. */
  private dollar(cmd: CommandWords, depth: number): void {
    const source = this.source;
    const next = source[this.i + 1];
    if (next === "(" && depth < 20) { this.substitution(cmd, ")", 2, depth); return; }
    if (next === "{") {
      let open = 0;
      this.i++;
      do { if (source[this.i] === "{") open++; else if (source[this.i] === "}") open--; this.i++; } while (open > 0 && this.i < source.length);
      cmd.append("\0");
      return;
    }
    // A variable's value is not known: \0 stands for it, so no word made of one reads as a name or a flag.
    cmd.append("\0"); this.i++;
  }

  /** A substitution whose opening is `skip` characters at i: its commands are read, and its value stands as \0 in the word. */
  private substitution(cmd: CommandWords, close: ")" | "`", skip: number, depth: number): void {
    this.i += skip;
    this.list(close, depth + 1);
    cmd.append("\0");
  }

  /** `#` starting a word: the rest of the line. */
  private comment(): void {
    while (this.i < this.source.length && this.source[this.i] !== "\n") this.i++;
  }

  /** A newline at i ends the command; the heredocs it opened are read from the next line. */
  private newline(cmd: CommandWords): void {
    cmd.endCommand();
    this.i++;
    for (const heredoc of cmd.takeHeredocs()) this.heredocBody(heredoc);
  }

  /** A heredoc's lines, to its tag; one with an expansion in it reads as a file to its command. */
  private heredocBody({ tag, tabs, words: reader }: { tag: string; tabs: boolean; words: Words }): void {
    const source = this.source;
    while (this.i < source.length) {
      const eol = source.indexOf("\n", this.i);
      const line = source.slice(this.i, eol < 0 ? undefined : eol);
      this.i = eol < 0 ? source.length : eol + 1;
      if ((tabs ? line.replace(/^\t+/, "") : line) === tag) break;
      if (/[$`]/.test(line) && !reader.includes(READS_FILE)) reader.push(READS_FILE);
    }
  }

  /** `<`, `>` or `&>` at i: a process substitution, a heredoc, or a redirection whose target is no argument. */
  private redirection(cmd: CommandWords, c: string, depth: number): void {
    const source = this.source;
    // The descriptor before it (`2>`) belongs to it.
    cmd.dropDescriptor();
    cmd.endWord();
    if (c !== "&" && source[this.i + 1] === "(" && depth < 20) { this.i += 2; this.list(")", depth + 1); cmd.substituted(); return; }
    if (source.startsWith("<<", this.i) && source[this.i + 2] !== "<") {
      const tabs = source[this.i + 2] === "-";
      cmd.expectHeredocTag(tabs);
      this.i += tabs ? 3 : 2;
      return;
    }
    if (c === "<") cmd.readsFile();
    while (this.i < source.length && "<>&|".includes(source.charAt(this.i))) this.i++;
    cmd.expectRedirectTarget();
  }
}

/** Words that may stand before a command's name and change nothing about what it is. */
const BEFORE_COMMAND = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{", "time", "command", "exec", "env", "nohup"]);
/** Flags with which no pull request is created by the command itself. Short ones also in a cluster of switches (`-fw`). */
const CREATES_NOTHING = /^(?:--(?:web|dry-run|help)(?:=.*)?|-[defyw]*w[defyw]*|-h)$/;

/** A command's words from its name on. */
function fromName(words: Words): Words {
  let at = 0;
  for (let word = words[at]; word !== undefined; word = words[at]) {
    if (BEFORE_COMMAND.has(word) || /^[A-Za-z_]\w*\+?=/.test(word)) at++;
    else if (word === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(words[at + 1] ?? "")) at += 2;
    else break;
  }
  return words.slice(at);
}

/** Commands that print no link they were not given in the command itself. */
const PRINTS_NO_LINK = new Set(["pwd", "echo"]);
const PRINTS_NOTHING = new Set(["cd", "true", "false", ":", "test", "[", "unset", "sleep", "mkdir", "fi", "done", "}"]);
const GIT_PRINTS_NO_LINK = new Set(["add", "commit", "checkout", "switch", "fetch", "status", "rev-parse", "push"]);
/** These print what they read: the output of the command before them, unless they name a file. */
const FILTERS = new Set(["cat", "head", "tail", "tee", "grep"]);

/** Whether this command, not one that creates, might print a pull request's link. Unknown ones might. */
function mayPrintLink(words: Words, creates: readonly (PullRequestProvider | undefined)[]): boolean {
  const [name, ...args] = fromName(words);
  if (name === undefined) return false;
  // What a variable or a `$(…)` holds is not known here, nor what a file does.
  if (args.some((arg) => arg.includes("\0"))) return !PRINTS_NOTHING.has(name);
  if (PRINTS_NO_LINK.has(name) || PRINTS_NOTHING.has(name)) return false;
  // `set -e`; alone it prints every variable.
  if (name === "set") return args.length === 0 || !args.every((arg) => /^[-+]/.test(arg) || arg === "pipefail");
  // GitLab answers a push with the merge request its branch already has.
  if (name === "git") {
    const [sub] = args;
    return sub === undefined || !GIT_PRINTS_NO_LINK.has(sub) || (sub === "push" && creates.includes("gitlab"));
  }
  if (!FILTERS.has(name)) return true;
  if (name === "tee") return false;
  if (name === "grep" && args.some((arg) => /^-(?:-|[A-Za-z]*[rRf])/.test(arg))) return true;
  const named = args.filter((arg) => !/^[-+]/.test(arg) && !/^\d+$/.test(arg));
  return named.length > (name === "grep" ? 1 : 0);
}

/** Which tool's create command these words are, if they are one that creates. */
function createdWith(words: Words): PullRequestProvider | undefined {
  const [path, ...rest] = fromName(words);
  const name = path?.split("/").at(-1);
  const provider = name === "gh" ? "github" : name === "glab" ? "gitlab" : undefined;
  if (!provider) return undefined;
  /** The next word that is not `-R owner/repo`. */
  const subcommand = (): string | undefined => {
    while (rest.length) {
      const word = rest.shift()!;
      if (word === "-R" || word === "--repo") rest.shift();
      else if (!/^(?:--repo=|-R.)/.test(word)) return word;
    }
    return undefined;
  };
  if (subcommand() !== (provider === "github" ? "pr" : "mr")) return undefined;
  const verb = subcommand();
  if (verb !== "create" && verb !== "new") return undefined;
  return rest.some((word) => CREATES_NOTHING.test(word)) ? undefined : provider;
}

// ----------------------------------------------------------------- the output

/** More than any create command prints; a longer output is not worth reading. */
const OUTPUT_MAX = 1_000_000;

/** A tool result's text: a string, or the text blocks of a list. */
function outputText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block) => (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string" ? [(block as { text: string }).text] : [])).join("\n");
}

/**
 * The PRs one finished shell call opened (a failed call counts). gh's note
 * about an existing PR is not a link this call made; more links than create
 * commands (a loop) are all `unsure`.
 */
export function openedPullRequests(command: string, output: unknown): OpenedPullRequest[] {
  // Cheap first: this runs on every shell call of every task.
  if (!/\b(?:pr|mr)\b/.test(command) || !/\b(?:gh|glab)\b/.test(command)) return [];
  const text = outputText(output);
  if (!text.includes("https://") || text.length > OUTPUT_MAX) return [];
  const commands = simpleCommands(command);
  const creates = commands.map(createdWith);
  if (!creates.some(Boolean)) return [];
  const unsure = commands.some((words, i) => !creates[i] && mayPrintLink(words, creates));
  const found = new Map<string, { ref: PullRequestRef; ownLine: boolean }>();
  /** Named as already there: not this call's, wherever else it is printed. */
  const existed = new Set<string>();
  // eslint-disable-next-line no-control-regex -- terminal colours
  for (const line of linesWithLinks(text.replace(/\x1b\[[0-9;]*m/g, ""))) {
    for (const [link] of line.text.matchAll(/https:\/\/[^\s"'`<>()[\]{}|,;]+/g)) {
      const ref = parsePullRequestUrl(link.replace(/[.:!?*]+$/, ""));
      if (!ref || !creates.includes(ref.provider) || command.toLowerCase().includes(ref.url.toLowerCase())) continue;
      const key = pullRequestKey(ref.url);
      if (line.existed) existed.add(key);
      const ownLine = line.text.trim() === link;
      found.set(key, { ref, ownLine: ownLine || found.get(key)?.ownLine === true });
    }
  }
  return (["github", "gitlab"] as const).flatMap((provider) => {
    const all = [...found].filter(([key, entry]) => entry.ref.provider === provider && !existed.has(key)).map(([, entry]) => entry);
    // Both tools print the link on a line of its own; anything else printed it otherwise (`echo "PR: $URL"`) only if there is no such line.
    const own = all.some((entry) => entry.ownLine) ? all.filter((entry) => entry.ownLine) : all;
    // More links than create commands: a loop or a shell function ran one several times, or something else printed them.
    const extra = own.length > creates.filter((c) => c === provider).length;
    return own.map((entry) => ({ ...entry.ref, ...(unsure || extra ? { unsure: true as const } : {}) }));
  });
}

/** The lines holding a link; `existed`: gh named a pull request that was already there (on this line or the one before, blank lines aside). */
function linesWithLinks(text: string): Array<{ text: string; existed: boolean }> {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  return lines.flatMap((line, i) => line.includes("https://") ? [{ text: line, existed: /already exists/i.test(line) || /already exists/i.test(lines[i - 1] ?? "") }] : []);
}

// ----------------------------------------------------------------- the record

/** Put what a call opened on the record: once each, the newest OPENED_PULL_REQUESTS_KEEP. `at`: when that call started. A sure one takes an unsure one's place. */
export function addOpenedPullRequests(record: SubsessionRecord, refs: readonly OpenedPullRequest[], at: number): void {
  const sure = new Set(refs.filter((ref) => !ref.unsure).map((ref) => pullRequestKey(ref.url)));
  const kept = (record.openedPullRequests ?? []).filter((p) => !p.unsure || !sure.has(pullRequestKey(p.url)));
  const known = new Set(kept.map((p) => pullRequestKey(p.url)));
  const added = refs.filter((ref) => !known.has(pullRequestKey(ref.url))).map((ref) => ({ url: ref.url, at, ...(ref.unsure ? { unsure: true as const } : {}) }));
  if (added.length) record.openedPullRequests = [...kept, ...added].slice(-OPENED_PULL_REQUESTS_KEEP);
}

/** Every PR a task opened, oldest first, shell-read and a cloud task's `open_pr` ones; `at` only where creation time is unchecked. */
export function pullRequestsOf(record: Pick<SubsessionRecord, "openedPullRequests" | "remote">): Array<OpenedPullRequest & { at?: number }> {
  const byKey = new Map<string, OpenedPullRequest & { at?: number }>();
  const entries: Array<{ url: string; at?: number; unsure?: true }> = [...(record.remote?.repo?.pullRequests ?? []).map((p) => ({ url: p.url })), ...(record.openedPullRequests ?? [])];
  for (const { url, at, unsure } of entries) {
    const ref = parsePullRequestUrl(url);
    if (ref && !byKey.has(pullRequestKey(ref.url))) byKey.set(pullRequestKey(ref.url), { ...ref, ...(at !== undefined ? { at } : {}), ...(unsure ? { unsure } : {}) });
  }
  return [...byKey.values()].slice(-OPENED_PULL_REQUESTS_KEEP);
}
