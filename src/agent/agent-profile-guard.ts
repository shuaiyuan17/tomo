// Per-agent permission scoping, config `agentProfiles` (moved from permissions.ts).
import { config, RESERVED_AGENT_TYPE, type AgentProfile } from "../config.js";
import { log } from "../logger.js";
import type { ToolCall, ToolGate } from "../runtime/tool-gate.js";
import { ALLOW, deny } from "../runtime/tool-gate.js";
import { asPreToolUseHook, claudeToolCall } from "./claude-tool-call.js";
import { pathCandidates } from "./permission-paths.js";
import { writeVerbIn, writeTargets, segmentSpans, segmentWords, isCutOf, segmentCwd, HARMLESS_REDIRECT_TARGET, redirectTargets, isAbsoluteish, pathishTokens, landsIn, landsInWriteRoot } from "./bash-write-targets.js";
import { MONITOR_TOOL } from "./private-memory-guard.js";

// ---------------------------------------------------------------------------
// Per-agent permission scoping (config `agentProfiles`)
// ---------------------------------------------------------------------------

/**
 * POLICY, NOT A SANDBOX. Read this before trusting anything below.
 *
 * Every session runs `permissionMode: "bypassPermissions"` (sdk-options.ts) and
 * the SDK propagates that mode into subagents, so a subagent inherits the
 * daemon owner's entire machine. `AgentDefinition` scopes TOOLS but has no
 * notion of a path, so `tools: Read, Grep, Glob, Bash` on a "read-only
 * reviewer" is a full shell.
 *
 * These hooks close the accident-shaped part of that hole. They do NOT close
 * the adversarial-shaped part. The checks run in the daemon and the thing they
 * constrain is a CLI child process, which is the wrong side of a trust boundary
 * for a real sandbox — and by deliberate decision `readonly` allows `$(…)`,
 * backticks and pipes, any of which can assemble a command no token scan here
 * can see. An agent that wants out gets out.
 *
 * FOUR LIMITS WORTH KNOWING BEFORE YOU RELY ON THIS.
 *
 *  1. THE DAEMON DOES NOT KNOW A SUBAGENT'S CWD. The Agent tool's
 *     `isolation: "worktree"` never reports the worktree path back, so a
 *     RELATIVE token is a path whose destination is unknowable here. It is
 *     therefore never judged on the ALLOW side — `mkdir -p Sources/New` and
 *     `rm -rf build/Old` pass in `worktree` mode, which is the point of that
 *     mode — and on the DENY side it is resolved against the WORKSPACE, which
 *     is the cwd a subagent inherits when it has no worktree of its own. That
 *     is what catches `rm -rf memory`, `rm -rf *` and `git clean -fdx`. What
 *     it does not catch, and cannot, is an agent destroying its own worktree.
 *  2. `denyPaths` IS A WRITE FENCE, NOT A READ FENCE. A reviewer's job is to
 *     read the checkouts it must never modify. `denyReadPaths` is the separate,
 *     blunter list for the paths where reading is itself the harm.
 *  3. THE VERB LIST IS A LIST. It is long and it will still be incomplete;
 *     every entry is a command someone noticed. Treat a gap as a bug report,
 *     not as a security boundary that failed.
 *  4. A REDIRECTION INSIDE A QUOTED SUB-SHELL IS INVISIBLE.
 *     `sh -c 'cat x > /etc/passwd'` and `bash -c "… >> …"` put the whole
 *     command inside one quoted run, and {@link maskQuotedOperators} blanks
 *     shell operators inside quotes — which is exactly what it must do for
 *     `awk '$1 > 5' f`, and exactly wrong here. The two are the same bytes;
 *     telling them apart means knowing that `sh -c` re-parses its argument as
 *     a command, i.e. writing the shell parser this file has declined to
 *     write. `sh`/`bash`/`zsh` are not on the verb list either, so this is a
 *     hole, and it is the same hole as `$(…)`: an agent that reaches for
 *     `sh -c` to get a redirection past the guard is jailbreaking, which is
 *     v2's problem (a real sandbox), not a token scan's.
 *
 * Why PreToolUse and not `canUseTool`: `canUseTool` is handed an opaque
 * `agentID` with no `agent_type` (sdk.d.ts), so it cannot tell WHICH profile
 * applies — and a PreToolUse denial bypasses `canUseTool` anyway, the same
 * property the private-memory bar (`private-memory-guard.ts`) relies on.
 */

/** Tool-input fields that can name a path. `content` is deliberately absent:
 *  prose that happens to quote a protected path is not an access. */
const PATH_BEARING_INPUTS = ["file_path", "notebook_path", "path", "pattern", "glob", "command"] as const;

/** How much of a subagent's Bash command goes into the audit line. Enough to
 *  identify the command, short enough that a log shipper is not carrying whole
 *  heredocs. */
const BASH_AUDIT_CHARS = 120;

/**
 * The gate that applies the calling subagent's `agentProfiles` entry.
 *
 * Three populations, three outcomes:
 *  - THE SESSION'S OWN THREAD (no `caller.agentId`) — allowed before anything
 *    else runs. The owner's own turn is not scoped by this and never has been.
 *    The id is the test, not the type: the main thread of an `--agent` session
 *    has a type and no id.
 *  - A SUBAGENT WITH NO PROFILE — fail-OPEN, plus one `log.warn` per
 *    (session, agent type) naming the tool. The set lives in this closure and
 *    the closure is built once per live session, so "once per session per type"
 *    is structural rather than a counter someone has to maintain. The point of
 *    the warning is measurement: nobody knows the real tool surface of
 *    `general-purpose` / `Explore` / ad-hoc delegations, and fail-closed would
 *    break all of them on turn one. Flip the default once the logs say what it
 *    would cost.
 *  - A SUBAGENT WITH A PROFILE — {@link agentProfileCallDenial} decides.
 *
 * Every subagent shell call is logged at info regardless of the decision, so the
 * audit trail covers the fail-open population too — that is where the surface
 * being measured actually lives.
 *
 * `lookup` is a FUNCTION, not the map: it is resolved per tool call, so a
 * profile change does not have to wait for every live session to be recycled.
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
 * Does the call hand a command line to a shell? A `shell` call, and Monitor.
 * Monitor is matched BY NAME: it is kind `other` on purpose, because as a
 * `shell` call every other guard would start judging its command too.
 */
function runsShellCommand(call: ToolCall): boolean {
  return call.kind === "shell" || call.name === MONITOR_TOOL;
}

/** The command of a call {@link runsShellCommand} accepts, when it is a string. */
function shellCommandOf(call: ToolCall): string | undefined {
  if (call.kind === "shell") return call.command;
  // Monitor has no normalized field (see above): its `command` is read off the raw input.
  const command = (call.input as { command?: unknown } | null | undefined)?.command;
  return typeof command === "string" ? command : undefined;
}

/**
 * Why this call is refused under `profile` — or null when it is allowed.
 *
 * `denyReadPaths` is checked for EVERY tool, including the read and search
 * ones. Everything else is a write rule and only the write tools and the
 * shell reach it.
 */
export function agentProfileCallDenial(profile: AgentProfile, call: ToolCall, cwd: string): string | null {
  const secret = secretMentionDenial(profile, call, cwd);
  if (secret) return secret;

  if (call.kind === "write") {
    return call.path === undefined ? null : writeDenial(profile, call.path, cwd, call.name);
  }
  // Monitor's `command` is a shell command like Bash's: a `readonly` profile
  // that refused `Bash { command: "rm …" }` must refuse the same command
  // handed to Monitor.
  if (runsShellCommand(call)) {
    const cmd = shellCommandOf(call);
    return cmd === undefined ? null : bashDenial(profile, cmd, cwd);
  }
  return null;
}

/**
 * {@link agentProfileCallDenial} for a Claude tool name and input. Exported
 * for testing.
 */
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
 * First the raw input, BY FIELD NAME, whatever the tool: the secrets list
 * applies to tools no kind describes (an MCP tool with a `path`, Monitor's
 * `command`), so this cannot be read off the normalized fields alone. Then
 * the normalized fields, for a runtime whose input spells them another way;
 * a value already listed is not listed twice, so for a Claude call (whose
 * normalized fields are all among the six) the second half adds nothing.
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
 * `denyReadPaths` — the secrets list. ANY mention by ANY tool.
 *
 * Two passes, because each catches what the other misses. The RAW SUBSTRING
 * pass sees a path named somewhere the tokenizer does not look (inside a
 * heredoc body, inside a `--flag=…` cluster split some other way). The
 * RESOLUTION pass sees a path the raw text does not spell: `~/.ssh/id_rsa`,
 * a symlink into the private memory tree, `memory/private/x` relative to the
 * workspace the subagent inherited its cwd from.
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
 * the rule that decided it. Then `writeRoots` — UNLESS the mode is `full`,
 * which switches writeRoots off for the file tools exactly as it does for Bash:
 * a profile that says "this agent may run any command anywhere except these
 * paths" and then refuses its `Write` calls is incoherent, and the incoherence
 * was invisible because the two halves lived in different functions.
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
 * Bash, by mode. NOT A SHELL PARSER — see the header above.
 *
 * The order matters and is not arbitrary:
 *
 *  1. `none` refuses everything, before any parsing.
 *  2. `denyPaths` bind WRITES ONLY, so they are consulted only for a command
 *     that names a write verb or carries a redirection. `cat`, `git log` and
 *     `git -C <denyPath> worktree list` are reads and are allowed. (The read
 *     fence is `denyReadPaths`, applied to every tool one level up.)
 *  3. `full` stops here — the deny lists are its whole policy.
 *  4. Redirections are the write no verb scan can see (`echo x > y` names no
 *     write command at all), so they are checked against `writeRoots`.
 *  5. A write VERB is held to the writeRoots by the same test in both surviving
 *     modes, differing in one clause. See {@link writeVerbTargetDenial}.
 *
 * READONLY USED TO REFUSE THE VERB OUTRIGHT, AND CONTRADICTED ITSELF DOING IT.
 * A `readonly` profile with `/tmp` in its writeRoots allowed
 * `Write /tmp/ok` and `echo hi > /tmp/ok`, and refused `touch /tmp/marker`,
 * `mkdir -p /tmp/dd`, `cp /tmp/a /tmp/b` and `rm -rf /tmp/scratch` — the same
 * write, to the same permitted directory, decided three different ways
 * depending on which surface expressed it. The bar was not even a bar: `cat a >
 * b` walked round it, because a redirection names no verb. `readonly` now means
 * what its writeRoots say it means.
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
    // A relative target lands somewhere this code cannot know — not judged on
    // the allow side. It was already judged on the deny side above.
    if (!isAbsoluteish(target)) continue;
    if (!landsInWriteRoot(target, profile, cwd)) {
      return `the redirection target \`${target}\` is outside this agent's writeRoots.`;
    }
  }

  return verb ? writeVerbTargetDenial(profile, cmd, cwd) : null;
}

/**
 * Characters the shell expands: a variable or command substitution, a glob, a
 * brace list. Looked for in a segment AS TYPED, quoted or not — the word reader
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
 * Hold a write verb's targets to the writeRoots. ONE TEST, TWO MODES, ONE
 * CLAUSE OF DIFFERENCE.
 *
 * Both modes require every ABSOLUTE path token to land inside a writeRoot;
 * relative tokens are not judged, because the daemon does not know the cwd they
 * resolve against (limit 1 in the header).
 *
 * A QUOTED OR ESCAPED PATH WITH A SPACE IN IT IS ONE PATH, and is judged as the
 * whole word the shell builds. The flat tokens cut it at the space, which left
 * its start to be judged as if it were the path and the rest, now relative, not
 * judged at all. The flat tokens are still judged as well — they are what sees
 * inside a quoted command (`sh -c '…'`) — with one exception: the piece that is
 * only the start of a whole absolute word names no place of its own, and that
 * word is judged in its stead.
 *
 * `readonly` adds the clause: at least one absolute token must be PRESENT. That
 * is the whole of the distinction between the two modes, and it is the right
 * shape for it. A `readonly` agent may write only where it can name the place
 * out loud — `touch /tmp/marker` is a write to a directory its profile grants,
 * while `rm -rf x` and `rm -rf *` name a destination nobody in this process can
 * locate, so they stay refused. A `worktree` agent is trusted with its own
 * unnamed cwd and keeps `rm -rf build/Old`.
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
    const [wholeCwd, flatCwd] = repoints.map((words) => segmentCwd(words, cwd));
    const segCwds = [wholeCwd, ...withoutCuts([flatCwd], [wholeCwd], literal)].filter((dir, i, all) => dir !== cwd && all.indexOf(dir) === i);
    // A git segment repointed at an absolute worktree names its place out loud
    // even when its pathspecs are relative — that is what `-C` is for.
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
