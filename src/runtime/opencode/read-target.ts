/**
 * Which half of an OpenCode `read` the gates are asked about.
 *
 * The adapter (tool-call.ts) reads the call, not the disk, so it hands over a
 * `read` as two calls on the same path: a read of a file and a listing of a
 * directory, because OpenCode decides between them when the tool runs. Asked
 * both, the gates refuse what neither runtime would do: the read twin of a
 * group's OWN memory folder trips the rule for another group's folder (the
 * folder is not a file in it), so a group could not list its own folder on
 * OpenCode while Claude's `LS` of it is allowed. So the plugin looks first
 * and asks only the half that matches what is on disk: the listing for a
 * directory, the read for anything else.
 *
 * When the path cannot be looked at (missing, unreadable, not a string) both
 * halves are asked, as before; a missing path is refused after the gates
 * anyway (plugin.ts, `missingRead`).
 *
 * The look comes before the gates, so on its own a refusal would say what is
 * on disk: a listing's reason for a private folder, a read's for a private
 * file or a path that is not there. So when the half asked is refused, the
 * read half is asked too and its reason is the one given (`droppedRead`):
 * the wording of a refusal is the same whatever the path is.
 *
 * It is a look before the run, like every check of the disk in the plugin. A
 * path that is a file when looked at and a directory when OpenCode reads it
 * is listed after a read of it was judged. Without a link that swap shows
 * only what the caller put there itself (a directory made where a file was).
 * Through a link it is the turned link of plugin.ts's INSTRUCTION FILES: the
 * gates resolve a link when they judge it, so asking both halves would have
 * judged them against the same target and let the same swap through. A link
 * turned between the gate and the read is not closed here: a group's shell
 * cannot make one (its sandbox refuses link creation), and a link planted
 * outside the sandbox beforehand is a known gap.
 */
import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { ToolCall } from "../tool-gate.js";

/**
 * The calls of one OpenCode `read` that the gates are asked about: of a read
 * and a listing of the same path, the listing alone when the path is a
 * directory now and the read alone when it is anything else that exists.
 * Every other list is handed back as it is.
 */
export function readAsOnDisk(calls: readonly ToolCall[], workspaceDir: string): readonly ToolCall[] {
  if (calls.length !== 2) return calls;
  const [read, list] = calls as [ToolCall, ToolCall];
  if (read.kind !== "read" || list.kind !== "list" || typeof read.path !== "string" || read.path !== list.path) return calls;
  let directory: boolean;
  try {
    // Links followed, as OpenCode's read follows them.
    directory = statSync(resolve(workspaceDir, read.path)).isDirectory();
  } catch {
    return calls;
  }
  return [directory ? list : read];
}

/**
 * The read half `readAsOnDisk` left out of `calls`, or undefined when it left
 * none out. A refused listing is answered with this half's reason, so that a
 * refusal does not tell a folder from a file or a missing path.
 */
export function droppedRead(calls: readonly ToolCall[], judged: readonly ToolCall[]): ToolCall | undefined {
  return calls.length === 2 && judged.length === 1 && judged[0] === calls[1] ? calls[0] : undefined;
}
