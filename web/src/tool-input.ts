/**
 * How a tool call reads when it is opened, kept pure so it is testable: a
 * Bash call's input is its command line (not `{"command": …}`), paths under a
 * home folder read `~/…`, and a file tool's title splits its path into the
 * folder (dimmed) and the file. Anything not special-cased keeps its raw JSON.
 */

/**
 * A home folder at the start of a path: `/Users/<name>` (not `/Users/Shared`)
 * or `/home/<name>`, where a path can begin (line start, after a space, a
 * quote, `=`, `:`, `(`, `,` or shell punctuation). The name is only the
 * characters a user name has (letters, digits, `._-`): whatever follows it
 * must end a path's first part (`/`, a space, a quote, `;`, `&&`, `|` …) and is
 * kept as it is; anything else (`$b`) leaves the path alone. The browser is not told the daemon's home, so
 * this is a heuristic on the path's shape; the full path stays on hover and in
 * what Copy copies.
 */
const HOME = /(^|[\s"'=:(,;&|<>])(?:\/Users\/(?!Shared(?![A-Za-z0-9._-]))|\/home\/)[A-Za-z0-9._-]+(?=[/\s"',;&|<>)]|$)/gm;
export function shortenHome(text: string): string {
  return text.replace(HOME, "$1~");
}

/** What a call's INPUT section shows (`text`) and what its Copy copies (`copy`, the real value). */
export function toolInputView(name: string, input: string, truncated: boolean): { text: string; copy: string } {
  if (name === "Bash" && !truncated) {
    try {
      const parsed = JSON.parse(input) as unknown;
      const command = parsed && typeof parsed === "object" ? (parsed as { command?: unknown }).command : undefined;
      if (typeof command === "string") return { text: shortenHome(command), copy: command };
    } catch { /* not JSON: shown as it is */ }
  }
  return { text: shortenHome(input), copy: input };
}

/** Tools whose title is `<Tool> <path>`. */
const FILE_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit"]);

/**
 * A call's title as parts: a file tool's `verb`, its path's folder (`dir`,
 * with its trailing slash) and file (`base`); any other title whole
 * (`text`), home folders shortened. `full`: the title as it was, when
 * shortening changed it (for a hover).
 */
export function toolTitleView(name: string, summary: string): { text: string; full?: string } | { verb: string; dir: string; base: string; full?: string } {
  const short = shortenHome(summary);
  const full = short !== summary ? { full: summary } : {};
  const prefix = `${name} `;
  if (FILE_TOOLS.has(name) && short.startsWith(prefix) && short.length > prefix.length) {
    const path = short.slice(prefix.length);
    const cut = path.lastIndexOf("/") + 1;
    return { verb: name, dir: path.slice(0, cut), base: path.slice(cut), ...full };
  }
  return { text: short, ...full };
}
