/**
 * Which half of an OpenCode `read` the gates are asked about. The adapter
 * hands a `read` over as a read and a listing of the same path; asked both,
 * the gates refuse what neither runtime would do (a group listing its own
 * memory folder trips the read rule for another group's). So the plugin looks
 * at the disk and asks only the matching half; a path it cannot look at gets
 * both. A refused listing answers with the read half's reason (`droppedRead`),
 * so the wording never tells a folder from a file or a missing path.
 *
 * A look before the run: a path swapped between file and directory after it is
 * judged shows only what the caller put there. A link turned between gate and
 * read is not closed here: a group's sandbox refuses link creation, and a link
 * planted outside it beforehand is a known gap.
 */
import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { ToolCall } from "../tool-gate.js";

/** The listing alone for a directory, the read alone for anything else that exists; any other list as it is. */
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

/** The read half `readAsOnDisk` left out, if any. */
export function droppedRead(calls: readonly ToolCall[], judged: readonly ToolCall[]): ToolCall | undefined {
  return calls.length === 2 && judged.length === 1 && judged[0] === calls[1] ? calls[0] : undefined;
}
