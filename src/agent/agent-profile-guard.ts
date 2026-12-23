// Per-agent permission scoping, config `agentProfiles`.
import { config } from "../config.js";
import { RESERVED_AGENT_TYPE, type AgentProfile } from "../config/agent-profiles.js";
import { log } from "../logger.js";
import type { ToolCall, ToolGate } from "../runtime/tool-gate.js";
import { ALLOW, deny } from "../runtime/tool-gate.js";
import { asPreToolUseHook, claudeToolCall } from "./claude-tool-call.js";
import { pathCandidates } from "./permission-paths.js";
import { writeVerbIn, writeTargets, segmentSpans, segmentWords, isCutOf, segmentCwd, HARMLESS_REDIRECT_TARGET, redirectTargets, isAbsoluteish, pathishTokens, landsIn, landsInWriteRoot } from "./bash-write-targets.js";
import { MONITOR_TOOL } from "./private-memory-guard.js";

/**
 * Policy, not a sandbox. Every session runs `bypassPermissions`, which the SDK
 * passes to subagents, and `AgentDefinition` scopes tools but not paths, so a
 * "read-only reviewer" with Bash has a full shell. These hooks catch accidents,
 * not an adversary: `$(…)`, backticks and pipes can build what no token scan sees.
 *
 * Limits: a subagent's cwd is unknown (a worktree never reports its path), so a
 * relative token is never judged on the allow side and on the deny side is
 * resolved against the workspace; `denyPaths` fences writes, `denyReadPaths`
 * reads; the write-verb list is incomplete by nature; a redirection inside a
 * quoted sub-shell (`sh -c 'cat x > /etc/passwd'`) is invisible.
 *
 * PreToolUse, not `canUseTool`: the latter gets no `agent_type`, so it cannot
 * tell which profile applies.
 */

/** Tool-input fields that can name a path; not `content`: quoting a path is no access. */
const PATH_BEARING_INPUTS = ["file_path", "notebook_path", "path", "pattern", "glob", "command"] as const;

/** How much of a subagent's Bash command goes into the audit line. */
const BASH_AUDIT_CHARS = 120;

/**
 * The gate that applies the calling subagent's `agentProfiles` entry. The main
 * thread (no `caller.agentId`; an `--agent` session's has a type but no id) is
 * allowed. A subagent with no profile fails open with one warning per type:
 * the real tool surface of `general-purpose`, `Explore` and ad-hoc delegations
 * is unknown, and failing closed would break them. Every subagent shell call is
 * logged. `lookup` is read per call, so a profile change needs no restart.
 */
export function agentProfileGate(
  sessionKey: string | undefined,
  lookup: (agentType: string) => AgentProfile | undefined,
): ToolGate {
  const cwd = config.workspaceDir;
  const warnedTypes = new Set<string>();
  return (call) => {
    const agentId = call.caller?.agentId;
    if (agentId === undefined) return ALLOW;
    const agentType = call.caller?.agentType ?? RESERVED_AGENT_TYPE;

    if (runsShellCommand(call)) {
      const command = shellCommandOf(call);
      log.info(
        {
          key: sessionKey,
          agentType,
          agentId,
          command: command?.slice(0, BASH_AUDIT_CHARS),
        },
        "Subagent Bash call",
      );
    }

    const profile = lookup(agentType);
    if (!profile) {
      if (!warnedTypes.has(agentType)) {
        warnedTypes.add(agentType);
        log.warn(
          { key: sessionKey, agentType, tool: call.name },
          "Subagent has no agentProfiles entry — allowing unscoped (fail-open)",
        );
      }
      return ALLOW;
    }

    const reason = agentProfileCallDenial(profile, call, cwd);
    if (!reason) return ALLOW;
    log.warn(
      { key: sessionKey, agentType, tool: call.name, reason },
      "Blocked by agent permission profile",
    );
    return deny(`Blocked by the "${agentType}" agent permission profile: ${reason}`);
  };
}

/**
 * {@link agentProfileGate} as the Claude PreToolUse hook, failing closed: by
 * default a throwing callback lets the call through.
 */
export function agentProfileGuardHooks(
  sessionKey: string | undefined,
  lookup: (agentType: string) => AgentProfile | undefined,
) {
  return asPreToolUseHook(agentProfileGate(sessionKey, lookup));
}

/**
 * A `shell` call, or Monitor, matched by name: it is kind `other` on purpose,
 * or every other guard would judge its command as a shell's.
 */
function runsShellCommand(call: ToolCall): boolean {
  return call.kind === "shell" || call.name === MONITOR_TOOL;
}

function shellCommandOf(call: ToolCall): string | undefined {
  if (call.kind === "shell") return call.command;
  // Monitor has no normalized field: its `command` is read off the raw input.
  const command = (call.input as { command?: unknown } | null | undefined)?.command;
  return typeof command === "string" ? command : undefined;
}

/**
 * Why this call is refused under `profile`, or null. `denyReadPaths` applies to
 * every tool; every other rule is a write rule (write tools and the shell).
 */
function agentProfileCallDenial(profile: AgentProfile, call: ToolCall, cwd: string): string | null {
  const secret = secretMentionDenial(profile, call, cwd);
  if (secret) return secret;

  if (call.kind === "write") {
    return call.path === undefined ? null : writeDenial(profile, call.path, cwd, call.name);
  }
  if (runsShellCommand(call)) {
    const cmd = shellCommandOf(call);
    return cmd === undefined ? null : bashDenial(profile, cmd, cwd);
  }
  return null;
}

/** {@link agentProfileCallDenial} for a Claude tool name and input. Exported for testing. */
export function agentProfileDenial(
  profile: AgentProfile,
  toolName: string,
  toolInput: unknown,
  cwd: string,
): string | null {
  return agentProfileCallDenial(profile, claudeToolCall(toolName, toolInput), cwd);
}

/** A string a call names a path in: where it was found, and whether it is a command line. */
interface PathMention { field: string; value: string; command: boolean }

/**
 * Every string of the call that can name a path: the raw input by field name,
 * whatever the tool (an MCP tool's `path`, Monitor's `command`), then the
 * normalized fields for a runtime that spells them another way.
 */
function pathMentions(call: ToolCall): PathMention[] {
  const out: PathMention[] = [];
  const add = (field: string, value: unknown, command: boolean): void => {
    if (typeof value !== "string" || value.length === 0) return;
    if (out.some((m) => m.value === value && m.command === command)) return;
    out.push({ field, value, command });
  };
  if (call.input && typeof call.input === "object") {
    const ti = call.input as Record<string, unknown>;
    for (const field of PATH_BEARING_INPUTS) add(field, ti[field], field === "command");
  }
  switch (call.kind) {
    case "shell": add("command", call.command, true); break;
    case "read": case "write": case "list": add("path", call.path, false); break;
    case "glob": add("pattern", call.pattern, false); add("path", call.path, false); break;
    case "grep": add("path", call.path, false); add("glob", call.glob, false); break;
    // No path field of their own: the raw input pass above is all there is to read. Listed, not
    // defaulted, so a new kind of call has to say here where its paths are.
    case "mcp": case "subagent": case "other": break;
  }
  return out;
}

/**
 * `denyReadPaths`: any mention by any tool. A raw substring pass catches what
 * the tokenizer skips (a heredoc body); a resolution pass catches what the text
 * does not spell (`~/.ssh/id_rsa`, a symlink, a path relative to the workspace).
 */
function secretMentionDenial(profile: AgentProfile, call: ToolCall, cwd: string): string | null {
  if (profile.denyReadPaths.length === 0) return null;
  for (const { field, value, command } of pathMentions(call)) {
    const spelled = profile.denyReadPaths.find((deny) => value.includes(deny));
    if (spelled) {
      return `\`${spelled}\` is on this agent's denyReadPaths, and ${call.name}'s \`${field}\` names it.`;
    }
    const candidates = command ? pathishTokens(value) : [value];
    const hit = candidates.find((c) => landsIn(c, profile.denyReadPaths, cwd, false));
    if (hit !== undefined) return `\`${hit}\` is on this agent's denyReadPaths (not readable by this agent).`;
  }
  return null;
}

/**
 * A write tool's target: `denyPaths` first, so the deciding rule is reported,
 * then `writeRoots`, which `full` switches off as it does for Bash.
 */
function writeDenial(profile: AgentProfile, p: string, cwd: string, toolName: string): string | null {
  if (landsIn(p, profile.denyPaths, cwd, false)) {
    return `\`${p}\` is on this agent's denyPaths (readable, but not writable by this agent).`;
  }
  if (profile.bash === "full") return null;
  if (!landsInWriteRoot(p, profile, cwd)) {
    return profile.writeRoots.length === 0
      ? `this agent has no writeRoots, so ${toolName} is denied everywhere.`
      : `\`${p}\` is outside this agent's writeRoots (${profile.writeRoots.join(", ")}).`;
  }
  return null;
}

/**
 * Bash, by mode, in order: `none` refuses everything; `denyPaths` are checked
 * only for a command that writes (a verb or a redirection), so `cat` and
 * `git -C <denyPath> log` pass; `full` stops there; redirections, then write
 * verbs ({@link writeVerbTargetDenial}), are held to `writeRoots`.
 */
function bashDenial(profile: AgentProfile, cmd: string, cwd: string): string | null {
  if (profile.bash === "none") {
    return "the Bash tool is not available to this agent type (bash: \"none\").";
  }

  const verb = writeVerbIn(cmd);
  const redirects = redirectTargets(cmd);

  const blocked = writeTargets(cmd, verb, redirects, cwd)
    .find((target) => landsIn(target.path, profile.denyPaths, cwd, true));
  if (blocked) {
    return `${blocked.why} \`${blocked.path}\`, which is on this agent's denyPaths (readable, but not writable by this agent).`;
  }

  if (profile.bash === "full") return null;

  for (const target of redirects) {
    if (HARMLESS_REDIRECT_TARGET.test(target)) continue;
    // A relative target's place is unknown: judged only on the deny side.
    if (!isAbsoluteish(target)) continue;
    if (!landsInWriteRoot(target, profile, cwd)) {
      return `the redirection target \`${target}\` is outside this agent's writeRoots.`;
    }
  }

  return verb ? writeVerbTargetDenial(profile, cmd, cwd) : null;
}

/**
 * Characters the shell expands, looked for in a segment as typed: the word
 * reader drops a bare backtick, and an expansion glued to a quoted word
 * (`"/a b/"*`) changes that word after it was read.
 */
const EXPANDS = /[$`*?[\]{}]/;

/** A segment cut at a backslash-newline: the shell joins its last word to the next line. */
const CONTINUES = /\\$/;

/**
 * `pieces` without each one that is only the start of one of `words`, cut at
 * its first space ({@link isCutOf}); one piece per word. Only when the segment
 * is `literal` (nothing the shell expands or continues), and never for a word
 * starting with `~`, whose quoting the word no longer shows.
 */
function withoutCuts(pieces: string[], words: string[], literal: boolean): string[] {
  const out = [...pieces];
  if (!literal) return out;
  for (const word of words) {
    if (word.startsWith("~")) continue;
    const at = out.findIndex((piece) => isCutOf(piece, word));
    if (at !== -1) out.splice(at, 1);
  }
  return out;
}

/**
 * Hold a write verb's targets to the writeRoots: every absolute token must land
 * inside one (relative tokens are not judged). A quoted path with a space is
 * judged as the whole word; flat tokens too (they see inside `sh -c '…'`),
 * except a piece that is only the start of a whole word. `readonly` also needs
 * at least one absolute target (`rm -rf *` names no place); `worktree` trusts
 * its own unnamed cwd.
 */
function writeVerbTargetDenial(
  profile: AgentProfile,
  cmd: string,
  cwd: string,
): string | null {
  for (const span of segmentSpans(cmd)) {
    const segVerb = writeVerbIn(span.segment);
    if (!segVerb) continue;
    // The program is not a place: `/bin/rm` does not need `/bin` as a writeRoot.
    const { flat, whole, repoints } = segmentWords(span);
    const literal = !EXPANDS.test(span.source) && !CONTINUES.test(span.source);
    const wholePaths = whole.flatMap(pathCandidates).filter(isAbsoluteish);
    const flatPaths = withoutCuts(flat.flatMap(pathCandidates).filter(isAbsoluteish), wholePaths, literal);
    // Sinks, not places: `> /dev/null` must not hold `rm` to `/dev/null`.
    const absolute = [...flatPaths, ...wholePaths].filter((token) => !HARMLESS_REDIRECT_TARGET.test(token));
    // Where `git -C` / `--work-tree` points, read both ways like the paths.
    const [wholeCwd, flatCwd] = [segmentCwd(repoints[0], cwd), segmentCwd(repoints[1], cwd)];
    const segCwds = [wholeCwd, ...withoutCuts([flatCwd], [wholeCwd], literal)].filter((dir, i, all) => dir !== cwd && all.indexOf(dir) === i);
    // A git segment repointed at an absolute worktree names its place.
    if (profile.bash === "readonly" && absolute.length === 0 && segCwds.length === 0) {
      return `\`${segVerb}\` writes, and in "readonly" mode a write has to name an absolute path inside this agent's writeRoots (${profile.writeRoots.join(", ") || "none configured"}).`;
    }
    const outside = absolute.find((token) => !landsInWriteRoot(token, profile, cwd));
    if (outside !== undefined) {
      return `\`${segVerb}\` writes and \`${outside}\` is outside this agent's writeRoots.`;
    }
    const outsideCwd = segCwds.find((dir) => !landsInWriteRoot(dir, profile, cwd));
    if (outsideCwd !== undefined) {
      return `\`${segVerb}\` writes under \`${outsideCwd}\` (git -C / --work-tree), which is outside this agent's writeRoots.`;
    }
  }
  return null;
}
