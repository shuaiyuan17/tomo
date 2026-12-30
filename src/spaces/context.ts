import { realpathSync } from "node:fs";
import { join } from "node:path";
import { log } from "../logger.js";
import { spaceIdFromSessionKey } from "../sessions/keys.js";
import { readMemoryFile, SPACE_MEMORY_CORE_KB, spaceMemoryDir } from "../workspace/memory-index.js";
import { ensureProjectFiles, projectFilesPath } from "./files.js";
import { isProjectSessionKey } from "./project.js";
import { buildProjectPrompt, buildSpacePrompt } from "./prompt.js";

const SPACE_MEMORY_PROMPT_BYTES = SPACE_MEMORY_CORE_KB * 1024;
import type { SpaceStore } from "./store.js";

/**
 * A space's prompt as its session is built, read then: every session the
 * space starts sends it afresh (`snapshot: false`), so saved instructions
 * apply from the next one (`spaceService`). A deleted or unknown space gets
 * the empty frame, never the owner's prompt; an unreadable store
 * throws, so the turn fails rather than run without its instructions.
 *
 * `project` is `isProjectSessionKey` as read here, once: the session's prompt
 * and its options (sdk-options.ts) are built from this one answer.
 */
export function spaceContextFor(store: SpaceStore, workspaceDir: string, key: string): { staticPrompt: string; project?: true } | undefined {
  const id = spaceIdFromSessionKey(key);
  if (id === undefined) return undefined;
  if (!store.get(id)) return { staticPrompt: buildSpacePrompt("") };
  if (isProjectSessionKey(key, store)) {
    // Made when the project's session is first built; left out of the prompt when it cannot be used.
    const files = ensureProjectFiles(workspaceDir, id) ? projectFilesPath(id) : undefined;
    return { staticPrompt: buildProjectPrompt(store.readInstructions(id), spaceMemory(workspaceDir, id), spaceMemoryDir(id), files), project: true };
  }
  return { staticPrompt: buildSpacePrompt(store.readInstructions(id), spaceMemory(workspaceDir, id)) };
}

/** The space's own MEMORY.md, its first SPACE_MEMORY_PROMPT_BYTES at most; "" when there is none or it can't be read safely. */
function spaceMemory(workspaceDir: string, id: string): string {
  let root: string;
  try { root = realpathSync(join(workspaceDir, "memory")); } catch { return ""; }
  try {
    // The folder itself, not a link to one: readMemoryFile refuses a link only as the last part of the path.
    const dir = join(root, spaceMemoryDir(id));
    let real: string;
    try { real = realpathSync(dir); } catch { return ""; }
    if (real !== dir) return "";
    const read = readMemoryFile(join(dir, "MEMORY.md"), dir, false, undefined, SPACE_MEMORY_PROMPT_BYTES + 1, true);
    if (read === null || "refused" in read) return "";
    const text = read.bytes.subarray(0, SPACE_MEMORY_PROMPT_BYTES).toString("utf8");
    return read.bytes.length > SPACE_MEMORY_PROMPT_BYTES ? `${text.replace(/\uFFFD$/, "")}\n[cut at ${SPACE_MEMORY_CORE_KB} KB]` : text;
  } catch (err) {
    log.warn({ err, id }, "Could not read the space's MEMORY.md; building its prompt without it");
    return "";
  }
}
