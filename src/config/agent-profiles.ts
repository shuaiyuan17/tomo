import { isAbsolute, resolve as resolvePath } from "node:path";
import { z } from "zod";
import { log } from "../logger.js";
import { zodIssueDetail } from "../zod-issues.js";
import { describeValue, issues, validated } from "./validate.js";
import { expandUserPath } from "./paths.js";

/**
 * `none`: no Bash. `readonly`: a write must name its destination inside
 * `writeRoots` (`rm -rf *` names none); substitutions and pipes stay: this
 * guards accidents, not an agent assembling `rm` on purpose
 * (docs/permissions-and-privacy.md). `worktree`: as readonly, but relative
 * tokens are not judged for the allow side (the subagent's cwd is unknown).
 * `full`: only the deny lists apply.
 */
type AgentBashMode = "none" | "readonly" | "worktree" | "full";

/**
 * Absence is not denial: a type with no profile is unconstrained (one warning
 * per session per type), since built-in types' tool surfaces are unknown.
 * `denyPaths` is a write fence (reads fine); `denyReadPaths` refuses any
 * mention by any tool (secrets). `worktree` mode refuses the accidents that
 * hit the inherited workspace (`rm -rf memory`, `git clean -fdx`) but cannot
 * protect the agent's own worktree. Paths are expanded at load and must be
 * absolute (`expandProfilePaths`).
 */
export interface AgentProfile {
  /** Absolute roots this agent may write into. Empty: it may write nowhere
   *  (unless `bash` is `full`, which switches writeRoots off). */
  writeRoots: string[];
  /** Beats `writeRoots`, and a destructive verb on an ancestor is denied too. */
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
 * Asymmetric: a dropped writeRoot only narrows (a warning; an unset `$TMPDIR`
 * must not stop the daemon), a dropped deny entry widens (a `configIssues`
 * entry, refusing startup).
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

/** One bad entry drops only that type, with a `configIssues` entry, so the daemon refuses rather than run an agent believed fenced. */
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
