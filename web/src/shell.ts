/**
 * Short names for shell tasks, whose description is the whole command line
 * (`cd /long/path && git switch -q … && python3 - <<'EOF' …`). Pure, so the
 * card and the task view agree and it is testable.
 */

/** Home directories become ~ ; deep paths keep only their last part. */
export function shortenPaths(text: string): string {
  return text
    .replace(/(^|[\s'"=(])\/(?:Users|home)\/[^/\s'"]+(?=\/|\s|$|['")])/g, "$1~")
    .replace(/(^|[\s'"=(])((?:~|\/)[^\s'"]*\/)([^/\s'"]+)(?=$|[\s'")])/g, (match, lead: string, dir: string, last: string) =>
      dir.split("/").filter(Boolean).length >= 2 ? `${lead}…/${last}` : match);
}

/**
 * Split on && || ; | at the top level: not inside quotes, not escaped with a
 * backslash, not inside ( … ) or $( … ) (tracked by depth).
 */
function segments(line: string): Array<{ text: string; joiner: string }> {
  const out: Array<{ text: string; joiner: string }> = [];
  let current = "", quote = "", joiner = "", depth = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\" && quote !== "'") { current += c + (line[i + 1] ?? ""); i++; continue; }
    if (quote) { current += c; if (c === quote) quote = ""; continue; }
    if (c === "'" || c === '"') { quote = c; current += c; continue; }
    if (c === "(") { depth++; current += c; continue; }
    if (c === ")") { depth = Math.max(0, depth - 1); current += c; continue; }
    if (depth > 0) { current += c; continue; }
    const two = line.slice(i, i + 2);
    if (two === "&&" || two === "||") { out.push({ text: current.trim(), joiner }); joiner = two; current = ""; i++; continue; }
    if (c === ";" || c === "|") { out.push({ text: current.trim(), joiner }); joiner = c; current = ""; continue; }
    current += c;
  }
  out.push({ text: current.trim(), joiner });
  return out.filter((s) => s.text);
}

const SUBCOMMAND_TOOLS = new Set(["git", "npm", "npx", "pnpm", "yarn", "gh", "docker", "cargo", "go", "brew", "kubectl", "bun", "uv", "pip", "pip3", "make"]);
const tokens = (text: string) => text.match(/(?:[^\s'"]+|'[^']*'|"[^"]*")+/g) ?? [];
const base = (word: string) => word.replace(/^.*\//, "");

/** One segment as "cmd sub" / "script.sh arg" / "python3 (heredoc)". */
function describe(segment: string): string | undefined {
  const words = tokens(segment);
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words.shift(); // FOO=1 cmd
  const first = words[0];
  if (first === undefined) return undefined;
  const cmd = base(first);
  if (cmd === "cd") return undefined;
  if (/<<-?\s*['"]?\w+/.test(segment)) return `${cmd} (heredoc)`;
  const args = words.slice(1).filter((w) => !w.startsWith("-") && !w.includes("/") && !w.startsWith("~") && !w.startsWith("<") && !w.startsWith(">"));
  if (SUBCOMMAND_TOOLS.has(cmd) && args[0]) return `${cmd} ${args[0]}`;
  if (cmd === "sleep" && args[0]) return `sleep ${args[0]}`;
  const arg = args.find((w) => /^[\w.:@#-]{1,20}$/.test(w));
  return arg && !SUBCOMMAND_TOOLS.has(cmd) && /\.(sh|py|js|ts|mjs)$/.test(cmd) ? `${cmd} ${arg}` : cmd;
}

export const SHORT_NAME_MAX = 40;

/** A short, single-line name for a command line; at most SHORT_NAME_MAX characters. */
export function shellShortName(command: string): string {
  const [firstLine = command] = command.split("\n");
  let list = segments(firstLine);
  // A leading subshell `( … )` is described by what runs inside it.
  const sub = /^\(([\s\S]*)\)$/.exec(list[0]?.text ?? "")?.[1];
  if (sub !== undefined && list.length === 1) list = segments(sub);
  else if (sub !== undefined) list = [...segments(sub), ...list.slice(1)];
  const parts = list.flatMap((s) => { const name = describe(s.text); return name ? [{ ...s, name }] : []; });
  const [head, next] = parts;
  if (!head) return shortenPaths(firstLine).slice(0, SHORT_NAME_MAX) || "shell";
  let name = head.name;
  if (next && head.name.startsWith("sleep") && next.joiner !== "|") name += `; ${next.name}`;
  else if (next && next.joiner === "|") name += ` | ${next.name}`;
  return name.length > SHORT_NAME_MAX ? `${name.slice(0, SHORT_NAME_MAX - 1)}…` : name;
}

export const PROSE_LABEL_MAX = 80;

/** Han, kana and Hangul: text in these scripts is a sentence, never a command name. */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
/** Operators, redirects, substitutions: only a command line has them. */
const SHELL_OPERATORS = /&&|\|\||[|;<>`$]/;

/**
 * Whether a shell task's description is the model's own words ("用 stdin 重跑 codex 审 #539",
 * "Run the e2e suite") rather than the command line itself. The SDK hands over the Bash call's
 * `description` when there is one and the command otherwise, so the task carries either.
 * A sentence is one line without shell operators that has CJK in it, or opens with a
 * capitalised word and goes on (commands are lower case: `npm test`, `codex`).
 */
export function isProseDescription(text: string): boolean {
  const line = text.trim();
  if (!line || line.includes("\n") || SHELL_OPERATORS.test(line)) return false;
  return CJK.test(line) || /^\p{Lu}\p{Ll}*(?:-\p{L}+)*\s+\S/u.test(line);
}

/**
 * A shell task's label: a description in words is shown whole (on one line, cut with an ellipsis
 * past PROSE_LABEL_MAX), a command line by its short name (shellShortName).
 */
export function shellLabel(description: string): string {
  if (!isProseDescription(description)) return shellShortName(description);
  const line = description.trim().replace(/\s+/g, " ");
  return line.length > PROSE_LABEL_MAX ? `${line.slice(0, PROSE_LABEL_MAX - 1).trimEnd()}…` : line;
}

/** Shell-type tasks (their description is a command line). */
export function isShellTask(taskType: string): boolean {
  return taskType === "local_bash";
}

/** Tasks that have an output rather than a transcript: shell commands and Monitors. */
export function isOutputTask(taskType: string): boolean {
  return isShellTask(taskType) || taskType === "monitor";
}
