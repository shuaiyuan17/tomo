/**
 * Which GitHub pull requests and GitLab merge requests a task opened ITSELF,
 * read from its own shell calls (its subagents' included): the command must
 * really run `gh pr create` or `glab mr create`, and the link must be in what
 * that call printed. A link in a chat, a report or any other command's output
 * never counts.
 *
 * Biased one way: a missed one is a chip that is not shown, a wrong one puts
 * somebody else's work on the task. So anything ambiguous gives nothing, and
 * what is taken here is checked once more against the pull request's creation
 * time (pull-request-watch.ts). Whether the create command really ran cannot
 * be read from the text: where another command of the call could have printed
 * the link, it is `unsure`, and not shown until that check has passed.
 *
 * Pure: strings in, links out.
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

/**
 * A pull or merge request's link, whole, or undefined. Only the request's own
 * page: https, a plain host (no port, no login), no query, no fragment, and
 * nothing after the number.
 */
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
 * The simple commands a shell line runs, those inside `$(…)`, backticks,
 * `<(…)` and subshells included. Not a shell: quotes, comments, heredoc
 * bodies and redirections are told apart from commands, and that is all.
 * What it cannot see (a script, `eval`, `bash -c`, an alias, a variable
 * holding the command's name) is missed on purpose.
 */
function simpleCommands(source: string): Words[] {
  const out: Words[] = [];
  let i = 0;

  /** Reads commands until `end` (or the end of the text). */
  const list = (end: ")" | "`" | undefined, depth: number): void => {
    let words: Words = [];
    let word: string | undefined;
    /** The next word is a redirection's target, not an argument. */
    let redirect = false;
    const heredocs: Array<{ tag: string; tabs: boolean; words: Words }> = [];
    let heredocTag: { tabs: boolean } | undefined;
    const endWord = () => {
      if (word === undefined) return;
      if (heredocTag) { heredocs.push({ tag: word, tabs: heredocTag.tabs, words }); heredocTag = undefined; }
      else if (redirect) redirect = false;
      else words.push(word);
      word = undefined;
    };
    const endCommand = () => {
      endWord();
      redirect = false;
      if (words.length) out.push(words);
      words = [];
    };
    /** `$(`, `${`, `$'…'` or a plain `$`, at i. */
    const dollar = () => {
      const next = source[i + 1];
      if (next === "(" && depth < 20) { i += 2; list(")", depth + 1); word = `${word ?? ""}\0`; return; }
      if (next === "{") {
        let open = 0;
        i++;
        do { if (source[i] === "{") open++; else if (source[i] === "}") open--; i++; } while (open > 0 && i < source.length);
        word = `${word ?? ""}\0`;
        return;
      }
      // A variable's value is not known: \0 stands for it, so no word made of one reads as a name or a flag.
      word = `${word ?? ""}\0`; i++;
    };
    while (i < source.length) {
      const c = source.charAt(i);
      if (c === end) { i++; endCommand(); return; }
      if (c === "\\") { if (source[i + 1] !== "\n") word = (word ?? "") + (source[i + 1] ?? ""); i += 2; continue; }
      if (c === "'") {
        const close = source.indexOf("'", i + 1);
        word = (word ?? "") + source.slice(i + 1, close < 0 ? undefined : close);
        i = close < 0 ? source.length : close + 1;
        continue;
      }
      if (c === "$" && source[i + 1] === "'") {
        i += 2;
        word ??= "";
        while (i < source.length && source[i] !== "'") { if (source[i] === "\\") i++; word += source[i] ?? ""; i++; }
        i++;
        continue;
      }
      if (c === '"') {
        i++;
        word ??= "";
        while (i < source.length && source[i] !== '"') {
          if (source[i] === "\\") { word += source[i + 1] ?? ""; i += 2; }
          else if (source[i] === "$") dollar();
          else if (source[i] === "`" && end !== "`" && depth < 20) { i++; list("`", depth + 1); word += "\0"; }
          else { word += source[i]; i++; }
        }
        i++;
        continue;
      }
      if (c === "$") { dollar(); continue; }
      if (c === "`" && depth < 20) { i++; list("`", depth + 1); word = `${word ?? ""}\0`; continue; }
      if (c === "#" && word === undefined) { while (i < source.length && source[i] !== "\n") i++; continue; }
      if (c === "\n") {
        endCommand();
        i++;
        for (const { tag, tabs, words: reader } of heredocs.splice(0)) {
          while (i < source.length) {
            const eol = source.indexOf("\n", i);
            const line = source.slice(i, eol < 0 ? undefined : eol);
            i = eol < 0 ? source.length : eol + 1;
            if ((tabs ? line.replace(/^\t+/, "") : line) === tag) break;
            if (/[$`]/.test(line) && !reader.includes(READS_FILE)) reader.push(READS_FILE);
          }
        }
        continue;
      }
      if (c === " " || c === "\t" || c === "\r") { endWord(); i++; continue; }
      if (c === "<" || c === ">" || (c === "&" && source[i + 1] === ">")) {
        // The descriptor before it (`2>`) belongs to it.
        if (word !== undefined && /^\d+$/.test(word)) word = undefined;
        endWord();
        if (c !== "&" && source[i + 1] === "(" && depth < 20) { i += 2; list(")", depth + 1); word = "\0"; continue; }
        if (source.startsWith("<<", i) && source[i + 2] !== "<") {
          const tabs = source[i + 2] === "-";
          heredocTag = { tabs };
          i += tabs ? 3 : 2;
          continue;
        }
        if (c === "<") words.push(READS_FILE);
        while (i < source.length && "<>&|".includes(source.charAt(i))) i++;
        redirect = true;
        continue;
      }
      if (";&|()".includes(c)) { endCommand(); i++; continue; }
      word = (word ?? "") + c;
      i++;
    }
    endCommand();
  };

  list(undefined, 0);
  return out;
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
 * The pull requests one finished shell call opened. A failed call counts too
 * (`gh pr create && npm test` with a red test), but what gh says about a
 * branch that already had one is not a link this call made. More links than
 * create commands: there is no telling which are its own, so none.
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
    return own.length <= creates.filter((c) => c === provider).length ? own.map((entry) => ({ ...entry.ref, ...(unsure ? { unsure: true as const } : {}) })) : [];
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

/**
 * Every pull request a task opened, oldest first: those read from its shell
 * calls, and a cloud task's own (`open_pr` runs here and keeps them on its
 * repository). `at` is set only where the creation time is still to be checked.
 */
export function pullRequestsOf(record: Pick<SubsessionRecord, "openedPullRequests" | "remote">): Array<OpenedPullRequest & { at?: number }> {
  const byKey = new Map<string, OpenedPullRequest & { at?: number }>();
  const entries: Array<{ url: string; at?: number; unsure?: true }> = [...(record.remote?.repo?.pullRequests ?? []).map((p) => ({ url: p.url })), ...(record.openedPullRequests ?? [])];
  for (const { url, at, unsure } of entries) {
    const ref = parsePullRequestUrl(url);
    if (ref && !byKey.has(pullRequestKey(ref.url))) byKey.set(pullRequestKey(ref.url), { ...ref, ...(at !== undefined ? { at } : {}), ...(unsure ? { unsure } : {}) });
  }
  return [...byKey.values()].slice(-OPENED_PULL_REQUESTS_KEEP);
}
