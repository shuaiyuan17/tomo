/** How an opened tool call reads: a Bash command line, `~/…` paths, a file title split into folder and file; else raw JSON. */

import { shortenHome } from "../../src/web/tool-line.js";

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

/** `full`: the title as it was, when shortening changed it (for a hover). */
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
