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
 * Policy, not a sandbox.
 *
 * Every session runs `permissionMode: "bypassPermissions"` (sdk-options.ts) and
 * the SDK propagates that mode into subagents, so a subagent inherits the
 * owner's whole machine. `AgentDefinition` scopes tools but has no notion of a
 * path, so `tools: Read, Grep, Glob, Bash` on a "read-only reviewer" is a full
 * shell.
 *
 * These hooks catch accidents, not an adversary: the checks run in the daemon
 * against a CLI child process, and `readonly` deliberately allows `$(…)`,
 * backticks and pipes, any of which can assemble a command no token scan sees.
 *
 * Four limits:
 *  1. The daemon does not know a subagent's cwd: `isolation: "worktree"` never
 *     reports the path back. A relative token is therefore never judged on the
 *     allow side (`mkdir -p Sources/New`, `rm -rf build/Old` pass in `worktree`
 *     mode, which is its point), and on the deny side it is resolved against
 *     the workspace, the cwd a subagent without a worktree inherits. That
 *     catches `rm -rf memory`, `rm -rf *` and `git clean -fdx`; an agent
 *     destroying its own worktree is not caught.
 *  2. `denyPaths` fences writes, not reads: a reviewer must read the checkouts
 *     it must never modify. `denyReadPaths` is the separate list for paths
 *     where reading is itself the harm.
 *  3. The write-verb list is incomplete by nature; a gap is a bug report.
 *  4. A redirection inside a quoted sub-shell (`sh -c 'cat x > /etc/passwd'`)
 *     is invisible: `maskQuotedOperators` (bash-write-targets.ts) blanks
 *     operators inside quotes, as it must for `awk '$1 > 5' f`, and telling the
 *     two apart needs a shell parser. `sh`/`bash`/`zsh` are not write verbs
 *     either; this is the same hole as `$(…)`, closable only by a real sandbox.
 *
 * PreToolUse, not `canUseTool`: `canUseTool` gets an opaque `agentID` with no
 * `agent_type` (sdk.d.ts), so it cannot tell which profile applies, and a
 * PreToolUse denial bypasses `canUseTool` anyway (as `private-memory-guard.ts`
 * relies on).
 */

/** Tool-input fields that can name a path. `content` is deliberately absent:
 *  prose that happens to quote a protected path is not an access. */
const PATH_BEARING_INPUTS = ["file_path", "notebook_path", "path", "pattern", "glob", "command"] as const;

/** How much of a subagent's Bash command goes into the audit line: enough to
 *  identify it, without logging whole heredocs. */
const BASH_AUDIT_CHARS = 120;

/**
 * The gate that applies the calling subagent's `agentProfiles` entry.
 *
 * - The session's own thread (no `caller.agentId`) is allowed first. The id is
 *   the test, not the type: the main thread of an `--agent` session has a type
 *   and no id.
 * - A subagent with no profile fails open, with one `log.warn` per (session,
 *   agent type); the closure is built once per live session. The warning is
 *   measurement: the real tool surface of `general-purpose`, `Explore` and
 *   ad-hoc delegations is unknown, and failing closed would break them all.
 * - A subagent with a profile: {@link agentProfileCallDenial} decides.
 *
 * Every subagent shell call is logged at info whatever the decision, so the
 * audit covers the fail-open population too.
 *
 * `lookup` is resolved per tool call, so a profile change applies without
 * recycling live sessions.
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
 * {@link agentProfileGate} as the Claude PreToolUse hook. One entry that fails
 * CLOSED: by default a callback that throws lets the tool call through (and
 * under bypassPermissions nothing else stops it), so a crash here blocks the
 * call.
 */
export function agentProfileGuardHooks(
  sessionKey: string | undefined,
  lookup: (agentType: string) => AgentProfile | undefined,
) {
  return asPreToolUseHook(agentProfileGate(sessionKey, lookup));
}

/**
 * A `shell` call, or Monitor. Monitor is matched by name: it is kind `other` on
 * purpose, because as a `shell` call every other guard would judge its command.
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
 * Why this call is refused under `profile`, or null when it is allowed.
 * `denyReadPaths` applies to every tool; every other rule is a write rule,
 * reached only by the write tools and the shell.
 */
function agentProfileCallDenial(profile: AgentProfile, call: ToolCall, cwd: string): string | null {
  const secret = secretMentionDenial(profile, call, cwd);
  if (secret) return secret;

  if (call.kind === "write") {
    return call.path === undefined ? null : writeDenial(profile, call.path, cwd, call.name);
  }
  // Monitor's `command` is judged like Bash's.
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
 * Every string of the call that can name a path.
 *
 * First the raw input by field name, whatever the tool: the secrets list
 * applies to tools no kind describes (an MCP tool with a `path`, Monitor's
 * `command`). Then the normalized fields, for a runtime whose input spells
 * them another way; duplicates are skipped, so for a Claude call the second
 * half adds nothing.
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
  }
  return out;
}

/**
 * `denyReadPaths`, the secrets list: any mention by any tool.
 *
 * Two passes, each catching what the other misses. The raw substring pass sees
 * a path where the tokenizer does not look (a heredoc body, a `--flag=…`
 * cluster split another way). The resolution pass sees a path the raw text
 * does not spell: `~/.ssh/id_rsa`, a symlink into the private memory tree,
 * `memory/private/x` relative to the inherited workspace cwd.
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
 * A write tool's target.
 *
 * `denyPaths` first, so a path inside both a denyPath and a writeRoot reports
 * the rule that decided it. Then `writeRoots`, unless the mode is `full`, which
 * switches writeRoots off for the file tools exactly as for Bash.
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
 * Bash, by mode. Not a shell parser (see the file header). In order:
 *
 *  1. `none` refuses everything, before any parsing.
 *  2. `denyPaths` bind writes only, so they are consulted only for a command
 *     with a write verb or a redirection: `cat`, `git log` and
 *     `git -C <denyPath> worktree list` are allowed. (The read fence is
 *     `denyReadPaths`, applied to every tool one level up.)
 *  3. `full` stops here: the deny lists are its whole policy.
 *  4. Redirections, the write no verb scan sees (`echo x > y`), are checked
 *     against `writeRoots`.
 *  5. A write verb is held to the writeRoots ({@link writeVerbTargetDenial}),
 *     so `readonly` decides `touch /tmp/x` the same way as `Write /tmp/x` and
 *     `echo hi > /tmp/x`.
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
    // A relative target's place is unknown: not judged on the allow side (the
    // deny side judged it above).
    if (!isAbsoluteish(target)) continue;
    if (!landsInWriteRoot(target, profile, cwd)) {
      return `the redirection target \`${target}\` is outside this agent's writeRoots.`;
    }
  }

  return verb ? writeVerbTargetDenial(profile, cmd, cwd) : null;
}

/**
 * Characters the shell expands: a variable or command substitution, a glob, a
 * brace list. Looked for in a segment as typed, quoted or not: the word reader
 * drops a bare backtick, and an expansion glued to a quoted word (`"/a b/"*`)
 * changes that word after this code has read it.
 */
const EXPANDS = /[$`*?[\]{}]/;

/** A segment cut at a backslash-newline: the shell joins its last word to the next line. */
const CONTINUES = /\\$/;

/**
 * `pieces` without each one that is only the start of one of `words`, cut at
 * its first space ({@link isCutOf}). One piece goes per word, so the same
 * spelling named again on its own stays.
 *
 * Only a word that is the path as written stands in for its piece. One the
 * shell would still change does not, and its piece stays and is judged as
 * before: a leading `~` is the home directory only when it was not quoted,
 * which the word no longer shows; and when the segment holds anything the
 * shell expands or runs on into the next line (`literal` is false, see
 * {@link EXPANDS} and {@link CONTINUES}), no word of it does.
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
 * Hold a write verb's targets to the writeRoots, the same test in `readonly`
 * and `worktree` mode with one clause of difference.
 *
 * Both modes require every absolute path token to land inside a writeRoot;
 * relative tokens are not judged (limit 1 in the file header).
 *
 * A quoted or escaped path with a space is one path, judged as the whole word
 * the shell builds; cut at the space, its start would be judged as the path and
 * the relative rest not at all. The flat tokens are judged too (they see inside
 * a quoted `sh -c '…'`), except a piece that is only the start of a whole
 * absolute word, which is judged in its stead.
 *
 * `readonly` adds: at least one absolute token must be present. A `readonly`
 * agent writes only where it names the place (`touch /tmp/marker`), while
 * `rm -rf x` and `rm -rf *` name a destination nobody here can locate. A
 * `worktree` agent is trusted with its own unnamed cwd (`rm -rf build/Old`).
 */
function writeVerbTargetDenial(
  profile: AgentProfile,
  cmd: string,
  cwd: string,
): string | null {
  for (const span of segmentSpans(cmd)) {
    const segVerb = writeVerbIn(span.segment);
    if (!segVerb) continue;
    // The program is not a place (`/bin/rm -rf /tmp/scratch` writes to
    // `/tmp/scratch`, and `/bin` does not have to be a writeRoot for it):
    // neither list holds it.
    const { flat, whole, repoints } = segmentWords(span);
    const literal = !EXPANDS.test(span.source) && !CONTINUES.test(span.source);
    const wholePaths = whole.flatMap(pathCandidates).filter(isAbsoluteish);
    const flatPaths = withoutCuts(flat.flatMap(pathCandidates).filter(isAbsoluteish), wholePaths, literal);
    // `/dev/null` and friends are sinks, not places: `… > /dev/null` in the
    // same segment as `rm -rf /tmp/scratch` must not hold `rm` to `/dev/null`.
    const absolute = [...flatPaths, ...wholePaths].filter((token) => !HARMLESS_REDIRECT_TARGET.test(token));
    // Where `git -C` / `--work-tree` points, read both ways like the paths.
    const [wholeCwd, flatCwd] = [segmentCwd(repoints[0], cwd), segmentCwd(repoints[1], cwd)];
    const segCwds = [wholeCwd, ...withoutCuts([flatCwd], [wholeCwd], literal)].filter((dir, i, all) => dir !== cwd && all.indexOf(dir) === i);
    // A git segment repointed at an absolute worktree names its place even when
    // its pathspecs are relative.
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
