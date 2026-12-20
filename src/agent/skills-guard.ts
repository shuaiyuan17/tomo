// canUseTool: re-allow `.claude/skills/` under bypassPermissions.
import { config } from "../config.js";
import { isInsideExact, pathCandidates, realResolve, realDir, bashTokens } from "./permission-paths.js";

const SKILLS_DIR = `${config.workspaceDir}/.claude/skills/`;

/** {@link SKILLS_DIR} without its trailing slash: the containment root, which
 *  `path.relative` needs unsuffixed. */
const SKILLS_ROOT = `${config.workspaceDir}/.claude/skills`;

/** The trees the SDK protects under `bypassPermissions`, and therefore the
 *  ones a call routed here may be trying to reach. `skills/` is carved out of
 *  the first of them; nothing else in either is ever auto-approved. */
const PROTECTED_ROOTS = [`${config.workspaceDir}/.claude`, `${config.workspaceDir}/.git`];

/** SDK canUseTool callback. The SDK auto-approves most tools under
 *  `bypassPermissions`, but writes to `.claude/`, `.git/`, etc. are protected
 *  and fall through to canUseTool. Only `.claude/skills/` is re-allowed, so
 *  Tomo can manage its own skill library. See
 *  https://code.claude.com/docs/en/agent-sdk/permissions#permission-modes.
 *
 *  This is an allow predicate, so it tests containment, never
 *  `startsWith`/`includes`: an over-matching string test hands back what the
 *  SDK protected (`<ws>/.claude/skills/../settings.local.json` starts with the
 *  skills prefix and lands in `.claude/`; a Bash command that merely mentions
 *  the skills path, after the `rm` that does the damage, would pass whole).
 *  Paths go through {@link realResolve} (collapses `..`, follows symlinks,
 *  including one whose target does not exist yet, the normal case for a file
 *  about to be written) and then an exact containment test. */
export async function skillsCanUseTool(
  toolName: string,
  input: Record<string, unknown>,
): Promise<{ behavior: "allow"; updatedInput: Record<string, unknown> } | { behavior: "deny"; message: string }> {
  const filePath = (input.file_path ?? input.notebook_path ?? input.path) as string | undefined;
  if (filePath && landsInSkills(filePath)) {
    return { behavior: "allow", updatedInput: input };
  }
  // Bash mkdir, touch, etc.: see bashStaysInSkills.
  if (toolName === "Bash" && typeof input.command === "string" && bashStaysInSkills(input.command)) {
    return { behavior: "allow", updatedInput: input };
  }
  // The usual reason a command that touches nothing protected ends up here:
  // the SDK asks whenever it cannot tell what a command writes or deletes. Say
  // what to do, or the agent reads it as broken permissions and retries.
  if (toolName === "Bash" && typeof input.command === "string" && !namesProtectedPath(input.command)) {
    return { behavior: "deny", message: BASH_UNCLEAR_DENIAL };
  }
  return {
    behavior: "deny",
    message: `Permission required for ${toolName}${filePath ? ` on ${filePath}` : ""} — only ${SKILLS_DIR}** is auto-approved at this step.`,
  };
}

const BASH_UNCLEAR_DENIAL =
  "This command was not run: it could not be determined what it writes or deletes (often a `cd` followed by `rm` or a redirect, "
  + "or a path built by the shell). Retrying it as it is will be refused again. Split it into separate commands with absolute paths.";

/** Does the command spell `.claude` or `.git` as a path segment? Wording only, never a permission. */
function namesProtectedPath(cmd: string): boolean {
  return bashTokens(cmd).some((token) => /(^|[/=])\.(claude|git)(\/|$)/.test(token));
}

/** Does `p` really land at-or-inside `<ws>/.claude/skills`? Both sides are
 *  real-resolved, since the workspace may sit under a symlinked prefix. */
function landsInSkills(p: string): boolean {
  const real = realResolve(p, config.workspaceDir);
  if (real === null) return false;
  return isInsideExact(real, realDir(SKILLS_ROOT, config.workspaceDir) ?? SKILLS_ROOT);
}

/** Does `p` really land in a protected tree OUTSIDE the skills carve-out? */
function landsInProtectedNonSkills(p: string): boolean {
  const real = realResolve(p, config.workspaceDir);
  if (real === null) return false;
  if (landsInSkills(p)) return false;
  return PROTECTED_ROOTS.some((root) => isInsideExact(real, realDir(root, config.workspaceDir) ?? root));
}

/** Words that move the shell's working directory. Every relative token after
 *  one is resolved against a cwd this predicate does not know, so a command
 *  containing any of them is refused outright, like `$`, backtick and `~`. */
const CHANGES_DIRECTORY = new Set(["cd", "pushd", "popd", "chdir"]);

/** A token with `..` as a path segment (`../x`, `a/../../b`, a bare `..`).
 *  Not a substring test: `..foo` and `a..b` are ordinary names. */
function hasDotDotSegment(token: string): boolean {
  return token.split("/").includes("..");
}

/**
 * May this Bash command be auto-approved as skill-library housekeeping? All
 * required: at least one token really lands inside the skills dir; no token
 * lands elsewhere in a protected tree (`.claude/skills/../settings.local.json`,
 * `.git/config`); and the command has none of the words whose target this
 * cannot see. Anything else is denied, which costs a permission prompt, not a
 * capability. The unseeable words:
 *
 * - `$`, backtick and `~`; `~` is how a mention of the skills path smuggles a
 *   `~/.claude/...` target past a token scan.
 * - `cd`/`pushd`/`popd`/`chdir`: relative tokens are resolved here against the
 *   workspace, not where the command runs. `cd /ws/.claude/skills && rm -rf
 *   ../settings.local.json` would resolve to `/settings.local.json`, in no
 *   protected tree, and delete the file this callback exists to protect.
 * - `..` in any token: `landsInProtectedNonSkills` answers only for the root
 *   this predicate guessed, and a `..` target depends on a directory it does
 *   not know.
 */
function bashStaysInSkills(cmd: string): boolean {
  if (/[$`~]/.test(cmd)) return false;
  let touchesSkills = false;
  for (const word of bashTokens(cmd)) {
    if (CHANGES_DIRECTORY.has(word)) return false;
    for (const token of pathCandidates(word)) {
      if (hasDotDotSegment(token)) return false;
      if (landsInSkills(token)) {
        touchesSkills = true;
        continue;
      }
      if (landsInProtectedNonSkills(token)) return false;
    }
  }
  return touchesSkills;
}
