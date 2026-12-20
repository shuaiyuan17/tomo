import { isAbsolute, resolve as resolvePath } from "node:path";
import { z } from "zod";
import { log } from "../logger.js";
import { zodIssueDetail } from "../zod-issues.js";
import { describeValue, issues, validated } from "./validate.js";
import { expandUserPath } from "./paths.js";

/**
 * How much of the Bash tool an agent type keeps.
 *
 *  - `none`: no Bash at all.
 *  - `readonly`: a write has to name its destination, and that destination has
 *    to be inside `writeRoots`. `touch /tmp/marker` is fine when `/tmp` is a
 *    writeRoot; `rm -rf x` and `rm -rf *` are not, because nothing in this
 *    process can say where they land. Neither is `>`/`>>` onto an absolute
 *    target outside `writeRoots`. Command substitution, backticks and pipes
 *    stay: a reviewer lives on `git log $(git merge-base main HEAD)`, and this
 *    guards against accidents, not an agent deliberately assembling `rm` out
 *    of `$(…)` (see "This is policy, not a sandbox" in
 *    docs/permissions-and-privacy.md).
 *  - `worktree`: `readonly` minus the must-name-it clause. An absolute path
 *    token on a write command still has to land inside `writeRoots`; a
 *    relative one is not judged for the allow side, because the daemon is not
 *    told where a subagent's cwd is, so `rm -rf build/Old` works. See
 *    AgentProfile for what that does and does not fence.
 *  - `full`: only `denyPaths` / `denyReadPaths` apply, to Bash and to the
 *    file-writing tools; `writeRoots` stop constraining the agent.
 */
type AgentBashMode = "none" | "readonly" | "worktree" | "full";

/**
 * The permission envelope for one subagent type.
 *
 * Absence is not denial: an agent type with no profile is unconstrained
 * (fail-open, one `log.warn` per session per type). The tool surface of
 * `general-purpose`, `Explore` and ad-hoc delegations is unknown, and a
 * fail-closed default would break each of them on the first turn; the warning
 * measures that surface.
 *
 * The two deny lists differ in kind. `denyPaths` is a write fence: a reviewer
 * reads the checkouts it must never modify, so `git -C ~/Developer/app log`
 * and `cat ~/Developer/app/App.swift` are fine while `git -C
 * ~/Developer/app commit` and `rm -rf ~/Developer/app` are not.
 * `denyReadPaths` is the secrets list: any mention by any tool is refused, for
 * the paths where reading is the harm (`~/.ssh`, the config file with the
 * tokens, the owner's private memory).
 *
 * What `worktree` mode does not fence: a relative token is resolved against the
 * workspace for the deny check and not judged for the allow check, so an agent
 * inside its own worktree keeps a normal shell there (`mkdir -p Sources/New`,
 * `rm -rf build/Old`, `git commit -m msg`), while the accidents that hit the
 * workspace it inherited its cwd from (`rm -rf memory`, `rm -rf *`,
 * `git clean -fdx`, `rm -rf .`) are refused. It cannot stop an agent from
 * destroying its own worktree: the daemon is never told where that is.
 *
 * Paths are expanded at config load (`~`, `$VAR`, `${VAR}`) and must come out
 * absolute; what happens to one that does not depends on the list it is in
 * (see `expandProfilePaths`).
 */
export interface AgentProfile {
  /** Absolute roots this agent may write into. Empty: it may write nowhere
   *  (unless `bash` is `full`, which switches writeRoots off). */
  writeRoots: string[];
  /** Absolute paths this agent may not write to; reads are unaffected. Beats
   *  `writeRoots`: a denyPath nested inside a writeRoot still denies, and a
   *  destructive verb aimed at an ancestor of one is denied too, because
   *  `rm -rf <parent>` takes the protected path with it. */
  denyPaths: string[];
  /** Absolute paths this agent may not name at all, by any tool: the secrets
   *  list. Strictly stronger than `denyPaths`. */
  denyReadPaths: string[];
  /** Defaults to `none`: registering a profile narrows, so the omitted field
   *  is the narrow one. */
  bash: AgentBashMode;
}

/** `agent_type` stand-in the guard uses for a subagent that reported an
 *  `agent_id` and no type. Rejected as a profile key at parse time: a profile
 *  under this name would silently apply to every untyped subagent. */
export const RESERVED_AGENT_TYPE = "(unknown)";

const agentProfileSchema = z.object({
  writeRoots: z.array(z.string()).default([]),
  denyPaths: z.array(z.string()).default([]),
  denyReadPaths: z.array(z.string()).default([]),
  // Narrowest default: see AgentProfile.bash.
  bash: z.enum(["none", "readonly", "worktree", "full"]).default("none"),
});

/**
 * Expand one profile's path list, dropping anything that does not come out
 * absolute.
 *
 * The severity is asymmetric. A dropped `writeRoot` only narrows the agent
 * (worst case, a denial the operator fixes); a dropped `denyPath` /
 * `denyReadPath` widens it past a path the operator said it must never touch.
 * So a bad writeRoot is a `log.warn` and a bad deny entry is a `configIssues`
 * entry, which refuses daemon startup. This also keeps an unset `$TMPDIR` (a
 * writeRoot, absent under a bare `launchctl load`) from stopping the daemon.
 */
function expandProfilePaths(label: string, raw: string[], onInvalid: "warn" | "issue"): string[] {
  const out: string[] = [];
  for (const [index, entry] of raw.entries()) {
    const expanded = expandUserPath(entry).trim();
    if (!expanded || !isAbsolute(expanded)) {
      const detail = `${label}[${index}]: expected a path that expands to an absolute path `
        + `(got ${describeValue(entry)}, expanded to ${describeValue(expanded)}; dropping the entry)`;
      if (onInvalid === "issue") issues.push(detail);
      else log.warn({ entry, expanded }, detail);
      continue;
    }
    // `resolve` also strips the trailing slash `$TMPDIR` carries on macOS
    // (`/var/folders/…/T/`), which every containment test compares against an
    // unsuffixed parent.
    out.push(resolvePath(expanded));
  }
  return out;
}

/**
 * One bad entry drops only that agent type: falling the whole map back to `{}`
 * would silently unscope every other agent. Every drop raises a
 * `configIssues` entry, so the daemon refuses to start rather than run an
 * agent the operator believes is fenced in.
 */
export function parseAgentProfiles(raw: unknown): Record<string, AgentProfile> {
  if (raw === undefined || raw === null) return {};
  const record = validated("agentProfiles", z.record(z.string(), z.unknown()), raw, {});
  const profiles: Record<string, AgentProfile> = {};
  for (const [name, entry] of Object.entries(record)) {
    if (name === RESERVED_AGENT_TYPE) {
      // See RESERVED_AGENT_TYPE.
      issues.push(`agentProfiles.${name}: "${RESERVED_AGENT_TYPE}" is reserved for subagents that report no agent type (dropping the entry)`);
      continue;
    }
    const parsed = agentProfileSchema.safeParse(entry);
    if (!parsed.success) {
      const detail = zodIssueDetail(parsed.error);
      issues.push(`agentProfiles.${name}: ${detail} (got ${describeValue(entry)}; dropping the entry)`);
      continue;
    }
    const profile: AgentProfile = {
      writeRoots: expandProfilePaths(`agentProfiles.${name}.writeRoots`, parsed.data.writeRoots, "warn"),
      denyPaths: expandProfilePaths(`agentProfiles.${name}.denyPaths`, parsed.data.denyPaths, "issue"),
      denyReadPaths: expandProfilePaths(`agentProfiles.${name}.denyReadPaths`, parsed.data.denyReadPaths, "issue"),
      bash: parsed.data.bash,
    };
    // `"foo": {}` is almost always half-written, and means the opposite of a
    // missing entry: no profile is unconstrained, an empty one means no writes
    // and no shell.
    if (profile.writeRoots.length === 0 && profile.denyPaths.length === 0
      && profile.denyReadPaths.length === 0 && profile.bash === "none") {
      issues.push(`agentProfiles.${name}: profile has no writeRoots and bash defaults to none, so this agent can neither write nor run commands — add fields or remove it`);
    }
    profiles[name] = profile;
  }
  return profiles;
}
