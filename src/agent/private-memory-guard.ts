// Group-session / summoned-turn guard for memory/private/ (moved from permissions.ts).
import { config } from "../config.js";
import { log } from "../logger.js";
import { HOME_SCENE_DIR, MEMORY_DIR, PRIVATE_MEMORY_DIR, PRIVATE_MEMORY_SUBDIR } from "../workspace/index.js";
import { sandboxedBashCommand } from "./bash-sandbox.js";
import { MIXED_AUDIENCE_KEY } from "./audience.js";
import { loadedSettingsFiles } from "./setting-sources.js";
import { barredSearch, callIsBarredSearch, callIsHomeWrite, callNamesAmbiguousPath, callReachesHarnessData, callReachesOtherGroupMemory, callReachesPrivateMemory, isHarnessDataAccess, isHomeWrite, isOtherGroupMemoryAccess, isPrivateMemoryAccess, otherGroupMemoryDirs, SEARCH_TOOLS, SEND_MESSAGE_TOOL, attachmentPathsIn, effectiveSearchRoot, isSendMessageCall, messageOf } from "./private-memory-access.js";
import { GROUPS_MEMORY_SUBDIR, groupMemoryDir, isMemoryPathVisible, seesAllMemory } from "../workspace/memory-index.js";
export { barredSearch, isHarnessDataAccess, isHomeWrite, isPrivateMemoryAccess, SEARCH_TOOLS, SEND_MESSAGE_TOOL };
import { lstatSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { leadsToThisMachine } from "./local-address.js";
import { abs, foldPath, isAmbiguousPath, isInside, realResolve } from "./permission-paths.js";
import { landsInPrivate } from "./private-memory-reach.js";
import { expandTilde } from "./bash-write-targets.js";
import { callGroupPathDenial, groupPathDenial, groupPathDenialReason, groupPathPolicy, permanentGrantDenial, type GroupPathPolicy } from "./group-fs-policy.js";
import type { BarredGroupAccess, BarredGroupAccessFor, MemoryView } from "../permissions/group-policy.js";
import { isMcpCall, mcpDenial, projectMcpServers } from "./mcp-access.js";
import { groupTempDir } from "./group-temp.js";
import { BUILT_IN_MCP_SERVER, policyPathProblem } from "../permissions/policy-config.js";
import { isTaskSessionKey } from "../sessions/keys.js";
import { SUBSESSION_SELF_TOOL_NAMES } from "../mcp/task-tool-names.js";
import { placesFor } from "../permissions/policy-places.js";
import type { PermissionAssessment } from "../permissions/broker.js";
import { ALLOW, deny, type GateDecision, type ToolCall, type ToolGate } from "../runtime/tool-gate.js";
import { asPreToolUseHook, claudeToolCall } from "./claude-tool-call.js";

// ---------------------------------------------------------------------------
// Group-session guard for memory/private/
// ---------------------------------------------------------------------------

/**
 * Why the turn in flight may not reach `memory/private/` — or `null` when it
 * may.
 *
 * Two bars, not one, because the session key is not the whole story. A GROUP
 * session is barred for its whole life. A `dm:` session is barred only for the
 * duration of a SUMMONED turn: `/summon` routes a group's messages onto the
 * owner's dm: session (router `summonGroup`), so `isGroupSessionKey("dm:x")`
 * is false for turns that any participant of that group can steer.
 */
export type PrivateMemoryBar = "group-session" | "summoned-turn";

/**
 * The ONE place the bar is decided, so every enforcement point agrees.
 *
 * Read by the PreToolUse hook (sdk-options.ts; through it, the `send_message`
 * tool), by `Agent.isPrivateMemoryBarred` (the outbound `MEDIA:` check in
 * delivery-pipeline.ts and proactive-send.ts) and `Agent.isAttachmentBarred`,
 * and by the memory tools' `access` and the permission tool's `scope` getters
 * (mcp/internal-server.ts). A second, independently-written copy of this rule
 * is how one of them ends up open while the others are shut.
 *
 * `isGroup` rather than the session key, deliberately: this module has no
 * business parsing session keys (that is `sessions/keys.ts`), and taking the
 * answer as a parameter keeps its import graph small enough that the guard can
 * be unit-tested without booting the world.
 */
export function privateMemoryBarFor(
  isGroup: boolean,
  isOwnAudienceTurn?: () => boolean,
  /** The turn belongs to a `groupFullAccess` group (`Agent.fullAccessGroup`):
   *  no bar at all, as on the owner's own turn (permissions/group-policy.ts). */
  fullAccess?: () => boolean,
): PrivateMemoryBar | null {
  if (fullAccess?.()) return null;
  if (isGroup) return "group-session";
  if (isOwnAudienceTurn && !isOwnAudienceTurn()) return "summoned-turn";
  return null;
}

/** Denial text for a group session — the session is barred for its lifetime. */
export const PRIVATE_MEMORY_GROUP_DENIAL =
  `\`memory/${PRIVATE_MEMORY_SUBDIR}/\` is DM-only and not accessible from group sessions. Scans rooted at \`memory/\` are also blocked — use Read on a specific public memory file.`;

/**
 * Denial text for a summoned turn. Names the reason and the way round it, so
 * the model can say why rather than retrying with a different spelling of the
 * same path. Deliberately does NOT say the file exists.
 */
export const PRIVATE_MEMORY_SUMMONED_DENIAL =
  `\`memory/${PRIVATE_MEMORY_SUBDIR}/\` is unavailable during a summoned turn. This turn's messages come from a group summoned into this session (or span several audiences), so the owner's private memory is not readable from it — the session key says "private DM", but a group is steering. Scans rooted at \`memory/\` are blocked for the same reason: use Read on a specific public memory file, or ask again in the owner's own DM (\`/dismiss\` ends the summon).`;

/**
 * Tomo's own state directories, barred on a barred turn: `<tomoHome>/data/`
 * and the sessions dir (normally inside it, but relocatable). Everything the
 * harness keeps about every conversation lives there.
 */
export function harnessDataDirs(): string[] {
  const dirs = new Set<string>();
  if (config.tomoHome) dirs.add(join(config.tomoHome, "data"));
  if (config.sessionsDir) dirs.add(config.sessionsDir);
  // A named profile can keep its Claude login on disk. A group grant to a
  // parent directory must not expose or let the group modify those files.
  for (const profile of config.auth?.profiles ?? []) dirs.add(profile.configDir);
  return [...dirs];
}

/** Denial text for a search rooted at, inside or above a barred directory. */
export function barredSearchDenialReason(bar: PrivateMemoryBar): string {
  return `On this turn a search may not start at, inside or above \`memory/${PRIVATE_MEMORY_SUBDIR}/\` or Tomo's \`~/.tomo/data/\` (${bar === "group-session" ? "a group session" : "a group is steering this session"}). Point \`path\` at the specific subdirectory you mean, below them and not containing them — for example a folder in the workspace other than \`memory/\`.`;
}

/** Denial text for a file-tool call into Tomo's `data/` on a barred turn. */
export function harnessDataDenialReason(bar: PrivateMemoryBar): string {
  return `Tomo's own state directory (\`~/.tomo/data/\`: transcripts, the inbox, the usage ledger) is not readable or writable ${bar === "group-session"
    ? "from a group session"
    : "during a summoned turn (a group is steering this session)"}. It holds every conversation, the owner's DMs included; use the tools for what you need from it.`;
}

export function privateMemoryDenialReason(bar: PrivateMemoryBar): string {
  return bar === "group-session" ? PRIVATE_MEMORY_GROUP_DENIAL : PRIVATE_MEMORY_SUMMONED_DENIAL;
}

/** Denial text for a file-tool call into another group's memory folder on a barred turn. */
export const OTHER_GROUP_MEMORY_DENIAL =
  "That folder under `memory/groups/` holds what another group chat saved; it is not available on this turn. Searches over `memory/groups/` as a whole are refused for the same reason: point at this chat's own folder.";

/** Denial text for a path that can mean two files ({@link isAmbiguousPath}). */
export const AMBIGUOUS_PATH_DENIAL =
  "Not available on this turn: the path goes through a link and back up with `..`, or starts with a special prefix, so it does not name one file. Use the plain absolute path.";

/**
 * Denial text for a write into Tomo's home on a barred turn. The home is the
 * owner conversation's alone (the design the owner approved): a group may
 * look at the scene, not change it.
 */
export function homeWriteDenialReason(bar: PrivateMemoryBar): string {
  return `\`home/\` (your home, the room the owner sees in the web UI) can only be changed from the owner's own conversation. ${bar === "group-session"
    ? "This is a group session: you may read the scene, not write it."
    : "This turn's messages come from a group summoned into this session, so the home is read-only for it; ask again in the owner's own DM."}`;
}

/**
 * Why the shell is withheld when it cannot be SANDBOXED — the fallback, no
 * longer the rule.
 *
 * Filtering the command TEXT was never the answer, and still isn't.
 * {@link bashTouchesMemory} is a token scan over what the model typed, and any
 * interpreter writes a path that text never spells:
 *
 *     node -e 'process.stdout.write(require("node:fs")
 *       .readFileSync("mem"+"ory/pri"+"vate/note.txt","utf8"))'
 *
 * — no `memory`, no `private`, no `$`, no backtick, no glob, nothing for a
 * regex to find. `python -c`, `perl -e`, `osascript -e`, `bash ./script.sh`,
 * and any script the agent wrote on an earlier turn are the same shape, and
 * they are not a list that can be completed: the argument to an interpreter is
 * a program, and deciding what a program reads is not a job for a regex.
 *
 * The text was the wrong LAYER, though, not the only one. A barred turn now gets
 * its shell, wrapped in a `sandbox-exec` profile that denies
 * `memory/private/` in the kernel — see `./bash-sandbox.ts`. The assembled path
 * above gets `EPERM` at `open(2)`, where the path is resolved and the spelling
 * has stopped mattering.
 *
 * This text is what remains for the case where that wrap cannot be built: a
 * malformed tool input (`sandboxedBashInput`), or `sandboxedBashCommand`
 * returning null — no `sandbox-exec` or no shell on the host, a policy marked
 * `unresolvable`, a foreign PreToolUse hook that could rewrite the wrap away,
 * a deny directory whose real path cannot be established, or the profile or
 * command failing to build. The fallback is WITHHOLD, never an unsandboxed
 * shell, so a host without the sandbox is no worse off than it was and a host
 * with it is not trusted to have it.
 */
export const PRIVATE_MEMORY_BASH_WITHHELD =
  `The Bash tool is not available on this turn. It normally runs inside a \`sandbox-exec\` profile that makes \`memory/${PRIVATE_MEMORY_SUBDIR}/\` unreadable at the kernel level, but that sandbox could not be set up on this host — and an unsandboxed shell is not offered as a substitute, because no filter over command text can scope a shell away from a directory (any interpreter can assemble a path the text never spells). Use Read on a named public file (MEMORY.md is already in your prompt), or Glob/Grep outside the memory tree.`;

/** Denial text for a web fetch of a service on this machine, for a group whose policy has `localhost` off. */
export const LOCAL_FETCH_DENIAL =
  "This group's policy keeps it away from services on this machine, and this address leads to one (or could not be looked up).";

/**
 * A web fetch of a group with `localhost` off. Claude's tool is judged by the
 * address; it follows a redirect on the same host and port only (or between a name and its `www.`). OpenCode's does, so
 * there the tool is refused and the sandboxed shell (curl) does the fetching.
 */
async function webFetchDecision(call: ToolCall): Promise<GateDecision> {
  if (call.name === "webfetch") return deny("This group's policy keeps it away from services on this machine, which this tool could be led to by a redirect. Fetch with curl in the shell, where that is held, or use websearch.");
  const url = call.input && typeof call.input === "object" ? (call.input as { url?: unknown }).url : undefined;
  return await leadsToThisMachine(url) ? deny(LOCAL_FETCH_DENIAL) : ALLOW;
}

/** Denial text for a shell call of a group whose policy says `shell: "off"`. */
export const SHELL_OFF_DENIAL =
  "This group has no shell: the owner turned it off in the group's policy, so no command runs here and asking for a permission does not change that. Use the file tools for what they can do.";

/** Denial text for a file-tool write of a group whose policy says `fileWrite: false`. */
export const FILE_WRITE_OFF_DENIAL =
  "This group cannot write files: the owner turned file writes off in the group's policy, so Write, Edit and NotebookEdit are refused here, and asking for a permission does not change that. Answer in the chat instead.";

/** Denial text for one of Tomo's own tools that a group's policy turns off (`tomoTools.deny`). */
export function tomoToolOffDenial(tool: string): string {
  return `${tool} is turned off for this group: the owner left it out of the group's policy, so it does not run here, and asking for a permission does not change that. Do without it, or say that the owner can do it in their own chat.`;
}

/**
 * The tool of Tomo's own server that `call` is, by its name there, or
 * undefined. Every runtime names it as an MCP call of `tomo-internal`
 * (claude-tool-call.ts; opencode/tool-call.ts).
 */
export function tomoToolOf(call: ToolCall): string | undefined {
  return call.kind === "mcp" && call.server === BUILT_IN_MCP_SERVER ? call.tool : undefined;
}

/**
 * Why a group's policy refuses this call outright (`fileWrite: false`, a tool in
 * `tomoTools.deny`), or null. On a task session its own reporting tools
 * (task_reply, task_finish, …) are never refused: they are how it ends.
 */
export function policyToolDenial(call: ToolCall, access: Pick<BarredGroupAccess, "tomoToolsDeny" | "fileWrite"> | undefined, sessionKey: string | undefined): string | null {
  if (!access) return null;
  if (call.kind === "write" && !access.fileWrite) return FILE_WRITE_OFF_DENIAL;
  const tool = tomoToolOf(call);
  if (tool === undefined || !access.tomoToolsDeny.includes(tool)) return null;
  if (sessionKey !== undefined && isTaskSessionKey(sessionKey) && (SUBSESSION_SELF_TOOL_NAMES as readonly string[]).includes(tool)) return null;
  return tomoToolOffDenial(tool);
}

/** Denial text for a path in memory outside what a group's policy lets it see (`memory`). */
export const HIDDEN_MEMORY_DENIAL =
  "Not available on this turn: that part of memory is not open to this group (the owner's policy for it names the folders it sees). Asking for a permission does not change that, and neither does another spelling of the path. Answer from what this chat can read.";

/**
 * Is `path` in memory/ but outside `view` (a group's `memory` policy), by its
 * name or by where it really leads? Compared folded, as the disk opens names.
 * `ownGroupDir`: the turn's own folder under groups/, which it always sees.
 */
export function memoryPathHidden(path: string, view: MemoryView, ownGroupDir: string | undefined): boolean {
  if (seesAllMemory(view)) return false;
  const expanded = expandTilde(path);
  const spelled = abs(expanded, config.workspaceDir);
  const real = realResolve(expanded, config.workspaceDir, true);
  const roots = [MEMORY_DIR, realResolve(MEMORY_DIR, config.workspaceDir, true)].filter((r): r is string => r !== null);
  const folded: MemoryView = { visible: view.visible === "all" ? "all" : view.visible.map(foldPath), core: view.core };
  const own = ownGroupDir === undefined ? undefined : foldPath(ownGroupDir);
  for (const candidate of real === null ? [spelled] : [spelled, real]) {
    for (const root of roots) {
      if (!isInside(candidate, root)) continue;
      const rel = relative(foldPath(root), foldPath(candidate)).split(sep).join("/");
      if (!isMemoryPathVisible(rel, folded, own)) return true;
    }
  }
  return false;
}

/**
 * The paths a file-tool call names (its file, a message's attachments, as
 * written or relative to the workspace), for {@link memoryPathHidden}. A
 * search is judged by the directory it really walks (effectiveSearchRoot: an
 * absolute Glob pattern replaces `path`).
 */
function pathsOfCall(call: ToolCall): string[] {
  if (call.kind === "read" || call.kind === "write") return call.path ? [call.path] : [];
  if (call.kind === "list" || call.kind === "glob" || call.kind === "grep") return [effectiveSearchRoot(call, config.workspaceDir)];
  if (isSendMessageCall(call)) {
    const message = messageOf(call);
    return message ? attachmentPathsIn(message) : [];
  }
  return [];
}

/**
 * Does a search walk part of memory `view` hides? Its root hidden, or at or
 * above memory/ itself (the workspace, a search with no path): such a walk
 * goes through every folder, so with any limit it is refused, as a search
 * above private memory is. A list of memory/ shows names only, and is judged
 * by its root alone.
 */
function searchWalksHiddenMemory(call: ToolCall, view: MemoryView): boolean {
  if (seesAllMemory(view) || (call.kind !== "glob" && call.kind !== "grep")) return false;
  const root = expandTilde(effectiveSearchRoot(call, config.workspaceDir));
  const real = realResolve(root, config.workspaceDir, true);
  const memory = [MEMORY_DIR, realResolve(MEMORY_DIR, config.workspaceDir, true)].filter((r): r is string => r !== null);
  return [abs(root, config.workspaceDir), ...(real === null ? [] : [real])].some((dir) => memory.some((m) => isInside(m, dir)));
}

/** The reason handed back for a denied Bash call: why the shell is gone, then
 *  why this turn is barred at all (and, for a summoned turn, the way round). */
export function privateMemoryBashDenial(bar: PrivateMemoryBar): string {
  return `${PRIVATE_MEMORY_BASH_WITHHELD}\n\n${privateMemoryDenialReason(bar)}`;
}

/** The SDK's `Monitor` tool: runs `command` in a shell (or opens a
 *  WebSocket) and streams each line back as an event, for as long as the
 *  watch lasts — past the end of the turn that started it. */
export const MONITOR_TOOL = "Monitor";

/**
 * Tools refused outright on a barred turn (audit P0-3).
 *
 * `Monitor` runs `command` in a shell and streams every stdout line back to
 * the model — a shell the Bash arm below never saw, unsandboxed. `Workflow`
 * runs a script of subagents. The schedulers (`CronCreate`, `ScheduleWakeup`,
 * `RemoteTrigger`) fire a fresh SDK-initiated turn later, with no inbound
 * audience attached, which on a `dm:` session resolves to the owner's scope.
 * `EnterWorktree` / `ExitWorktree` run git, with the hooks and commands the
 * repository names, outside the sandbox.
 * None of them is needed in a group; tomo's own `schedule_create`, which
 * records the caller's scope, is the way to schedule from one.
 *
 * (A background subagent keeps the audiences of the turn that started it,
 * subagent-audiences.ts; a background shell keeps its sandbox.)
 *
 * Returns the denial text, or null when the call may proceed.
 */
export function barredToolDenial(toolName: string, bar: PrivateMemoryBar): string | null {
  if (!BARRED_TURN_TOOLS.has(toolName)) return null;
  return `${toolName} is not available on this turn: it runs a shell or git, or schedules work, outside this turn's private-memory bar. Use Bash (sandboxed) for shell work, or schedule_create to schedule something.\n\n${privateMemoryDenialReason(bar)}`;
}

/** See {@link barredToolDenial}. */
export const BARRED_TURN_TOOLS: ReadonlySet<string> = new Set([
  MONITOR_TOOL, "Workflow", "CronCreate", "ScheduleWakeup", "RemoteTrigger",
  "EnterWorktree", "ExitWorktree",
]);

/**
 * A subagent asked for with its own worktree. Like `EnterWorktree`, the CLI
 * runs git for it itself, outside the sandbox, and git runs what the
 * repository's config and hooks name, which a group can write.
 */
function asksForWorktree(call: ToolCall): boolean {
  return call.kind === "subagent" && !!call.input && typeof call.input === "object"
    && (call.input as { isolation?: unknown }).isolation !== undefined;
}

/** Denial text for {@link asksForWorktree}. */
export const WORKTREE_DENIAL =
  "Not available on this turn: an isolated subagent has its worktree made by git outside the sandbox. Start the subagent without `isolation`, or run `git worktree add` in the shell.";

/** The guard that denies tool calls that could surface DM-only memory in a
 *  session that is not entitled to it, as a {@link ToolGate}: it judges a
 *  runtime-neutral `ToolCall` and answers allow, refuse, or (for the shell)
 *  allow with the input rewritten. {@link privateMemoryGuardHooks} is this
 *  gate as a Claude PreToolUse hook; per SDK docs, PreToolUse denies bypass
 *  canUseTool, so this enforces even in bypassPermissions mode. See
 *  {@link isPrivateMemoryAccess} for per-tool rules — substring matching wasn't
 *  enough since parent-dir scans, alternate relative paths, and shell `cd`
 *  tricks reach private/ without spelling the full path.
 *
 *  WHAT IT READS OFF THE CALL. The `kind` and its normalized fields wherever
 *  they carry what a rule needs: the shell's `command`, a `read` / `write`
 *  path, a search's `path` and pattern, the MCP server and tool, the caller.
 *  `name` and `input` where they do not: the tools refused by name
 *  ({@link barredToolDenial}), the text of a `send_message`, the path on a
 *  permission card ({@link toolPathOf}), the rewrite (which copies the whole
 *  raw input), and the log lines, which name the tool as the model knows it.
 *
 *  `bar` is a GETTER, resolved on every tool call, not a boolean fixed when the
 *  gate is built. The gate is installed once per live session
 *  (live-session-manager.ts), but a dm: session's entitlement changes turn to
 *  turn while a group is summoned into it — a fixed boolean would either leave
 *  the summoned window open or lock the owner out of their own memory for the
 *  life of the session.
 *
 *  THE SHELL IS REWRITTEN, NOT DENIED, while the bar is up. The command is wrapped in
 *  a `sandbox-exec` profile that denies `memory/private/` in the kernel
 *  (`./bash-sandbox.ts`) and handed back as the decision's `rewrite` (for
 *  Claude: the hook's `updatedInput`), so
 *  the turn keeps its shell and the directory stays unreachable however the path
 *  is spelled. `updatedInput` is the SDK's documented seam for this
 *  ("`updatedInput` - Modified tool input (PreToolUse only)") and is returned
 *  WITHOUT a `permissionDecision`: the CLI collects the rewritten input
 *  independently of the decision, so a bare rewrite neither approves the call
 *  nor suppresses the other PreToolUse guards — `deny` from any of them still
 *  wins. Only when the wrap is unavailable does the old outright deny stand;
 *  see {@link PRIVATE_MEMORY_BASH_WITHHELD}.
 *
 *  SUBAGENTS GO THROUGH HERE TOO. The SDK propagates the session's hooks into
 *  Agent-tool children, so a delegated `Bash` call on a barred turn reaches
 *  this same PreToolUse callback and is sandboxed by the same arm. That matters:
 *  `agentProfileGuardHooks` (agent-profile-guard.ts) fails OPEN for a subagent
 *  type with no profile, so a subagent is not a way round the bar only because
 *  this guard is not scoped to the main thread. */
export function privateMemoryGate(
  sessionKey: string | undefined,
  bar: (agentId?: string) => PrivateMemoryBar | null,
  pluginDirs: () => readonly string[] = () => [],
  /**
   * The group's access this call is judged by. `once`: may this call use the
   * session's Allow-once grants? Only a FOREGROUND call of the MAIN agent may
   * (see {@link callMayUseOnceGrants}); a getter that has no such grants ignores it.
   */
  groupAccess: BarredGroupAccessFor = () => undefined,
  scopedCallerKey: (agentId?: string) => string | undefined = () => undefined,
  /** Told of each sandboxed shell command and each file-tool call the group
   *  policy refuses: the card of a later `request_permission` shows it as the
   *  trigger. Observational only; it decides nothing. */
  noteCall: (text: string) => void = () => {},
  /** On a sub-session: the group whose memory folder is the task's own (its
   *  parent group; undefined: none). A task key names no group, so on a
   *  group-scoped task's turn this, not the session key, decides the own
   *  folder. The access is still looked up under the session key
   *  (`Agent.barredGroupAccess` → `taskAccess`): a group's extras and
   *  `unsandboxed` pass to its tasks only while it has `subsessions` on. */
  taskGroup?: { key: string | undefined },
): ToolGate {
  const ctx = { cwd: config.workspaceDir, memoryDir: MEMORY_DIR, privateDir: PRIVATE_MEMORY_DIR };
  const homeCtx = { cwd: config.workspaceDir, homeDir: HOME_SCENE_DIR };
  const dataCtx = { cwd: config.workspaceDir, dataDirs: harnessDataDirs() };
  const searchCtx = { cwd: config.workspaceDir, barredDirs: [PRIVATE_MEMORY_DIR, ...dataCtx.dataDirs] };
  // The settings files the query actually loads, so the shell arm can refuse when
  // one of them carries a PreToolUse hook that could undo the sandbox rewrite.
  // Derived from the same constant the query option uses (setting-sources.ts) —
  // the list must not be able to drift.
  const settingsFiles = loadedSettingsFiles(config.workspaceDir);
  // A gate that throws refuses the call (the adapter's entry says
  // `onFailure: "block"`): nothing here is caught and turned into an allow.
  return (call: ToolCall): GateDecision | Promise<GateDecision> => {
    // Cheap check first: `bar()` is a map lookup, the predicates below
    // can hit the filesystem. Order does not affect the outcome.
    // A subagent is judged by the turn that started it, not by those live now (subagent-audiences.ts).
    const agentId = call.caller?.agentId;
    const reason = bar(agentId);
    if (!reason) return ALLOW;
    const steering = (): string | undefined => scopedCallerKey(agentId);
    const ownGroupFor = (why: PrivateMemoryBar): string | undefined =>
      why === "group-session" && taskGroup ? taskGroup.key : groupKeyFor(why, sessionKey, steering);
    // By NAME: these are single tools of one runtime, and no kind describes them.
    const outlives = barredToolDenial(call.name, reason);
    if (outlives) {
      log.warn(
        { key: sessionKey, tool: call.name, bar: reason },
        "Blocked a tool that is unavailable on a private-memory-barred turn",
      );
      return deny(outlives);
    }
    if (asksForWorktree(call)) {
      log.warn({ key: sessionKey, tool: call.name, bar: reason }, "Blocked a subagent with its own worktree on a private-memory-barred turn");
      return deny(WORKTREE_DENIAL);
    }
    // What the group's policy turns off outright: file writes, and Tomo's own tools it names.
    const limits = groupAccessFor(reason, sessionKey, (groupKey) => groupAccess(groupKey, { once: false, agentId }), steering)?.access;
    const off = policyToolDenial(call, limits, sessionKey);
    if (off) {
      log.warn({ key: sessionKey, tool: call.name, bar: reason }, "Blocked a tool this group's policy turns off");
      return deny(off);
    }
    // Outside the sandbox, so no rule below holds an MCP server: it is the group's, or it is refused.
    if (isMcpCall(call)) {
      const access = groupAccessFor(reason, sessionKey, (groupKey) => groupAccess(groupKey, { once: false, agentId }), steering)?.access;
      const refused = mcpDenial(call, access?.mcpServers ?? [], [...Object.keys(config.mcpServers ?? {}), ...projectMcpServers(config.workspaceDir)]);
      if (refused) {
        log.warn({ key: sessionKey, tool: call.name, bar: reason }, "Blocked an MCP server that is not open to this group");
        return deny(refused);
      }
    }
    const isShell = call.kind === "shell";
    if (call.name === "WebFetch" || call.name === "webfetch") {
      const access = groupAccessFor(reason, sessionKey, (groupKey) => groupAccess(groupKey, { once: false, agentId }), steering)?.access;
      // `localhost` off is the policy's word for every way there, and this tool is not in the sandbox.
      if (access?.files.checked && !access.localhost) return webFetchDecision(call);
    }
    const once = callMayUseOnceGrants(call);
    const accessFor = (groupKey: string) => groupAccess(groupKey, { once, agentId });
    if (isShell) {
      // A turn belonging to an allowlisted group runs its shell UNSANDBOXED.
      // That is full trust, not a narrower hole: the Read/Edit/Glob/Grep/
      // MEDIA denials below still fire, but an unsandboxed shell can read
      // the same paths, so allowlisting a group hands its participants the
      // owner's private memory through Bash.
      const group = groupAccessFor(reason, sessionKey, accessFor, steering);
      if (group?.access.shell === "off") {
        log.warn({ key: sessionKey, tool: call.name, bar: reason }, "Blocked Bash: this group's policy has no shell");
        return deny(SHELL_OFF_DENIAL);
      }
      if (group?.access.shell === "unsandboxed") {
        log.info(
          { key: sessionKey, tool: call.name, allowlistedKey: group.key, bar: reason },
          "Bash allowed unsandboxed for allowlisted group",
        );
        return ALLOW;
      }
      // The turn's own group (the summoned one on a dm: session), which
      // may have no settings of its own: its memory folder is the one the profile
      // leaves readable under memory/groups/.
      const ownGroup = ownGroupFor(reason);
      const sandboxed = sandboxedShellInput(call, {
        settingsFiles,
        pluginDirs: pluginDirs(),
      }, groupPolicy(group?.access.files, dataCtx.dataDirs, group?.key, { ownGroupKey: ownGroup, localhost: group?.access.localhost === true, readOnly: group?.access.fileWrite === false, ...(group ? { memory: group.access.memory } : {}) }, ownTempDirFor(reason, ownGroup ?? sessionKey)));
      if (sandboxed) {
        noteCall(sandboxed.original);
        log.info(
          { key: sessionKey, tool: call.name, bar: reason },
          "Sandboxed Bash on a private-memory-barred turn",
        );
        return { allow: true, rewrite: sandboxed.input };
      }
    } else if (!callReachesPrivateMemory(call, ctx)) {
      // Searches, structurally: rooted at, inside or above any barred dir
      // is refused, whatever the pattern says (the predicates above judge
      // the pattern, which is the arm that kept leaking).
      if (callIsBarredSearch(call, searchCtx)) {
        log.warn({ key: sessionKey, tool: call.name, bar: reason }, "Blocked a search over a barred directory");
        return deny(barredSearchDenialReason(reason));
      }
      // Other groups' memory folders, reads and writes: what one group
      // saved is not another's to read.
      const ownGroup = ownGroupFor(reason);
      const ownGroupDir = ownGroup ? groupMemoryDir(ownGroup) : undefined;
      const groupCtx = { cwd: config.workspaceDir, memoryDir: MEMORY_DIR, ownGroupDir, otherGroupDirs: otherGroupMemoryDirs(MEMORY_DIR, ownGroupDir) };
      if (callReachesOtherGroupMemory(call, groupCtx)) {
        log.warn({ key: sessionKey, tool: call.name, bar: reason }, "Blocked access to another group's memory folder");
        return deny(OTHER_GROUP_MEMORY_DENIAL);
      }
      // Shared memory outside what the group's policy lets it see (`memory`), reads and writes.
      if (limits && (searchWalksHiddenMemory(call, limits.memory) || pathsOfCall(call).some((p) => memoryPathHidden(p, limits.memory, ownGroupDir)))) {
        log.warn({ key: sessionKey, tool: call.name, bar: reason }, "Blocked a part of memory this group's policy does not open");
        return deny(HIDDEN_MEMORY_DENIAL);
      }
      // The third barred directory, reads and writes: Tomo's own data/.
      if (callReachesHarnessData(call, dataCtx)) {
        log.warn({ key: sessionKey, tool: call.name, bar: reason }, "Blocked access to Tomo's data directory on a private-memory-barred turn");
        return deny(harnessDataDenialReason(reason));
      }
      // The second barred directory, write-only: Tomo's home.
      if (callIsHomeWrite(call, homeCtx)) {
        log.warn({ key: sessionKey, tool: call.name, bar: reason }, "Blocked a write to the home on a private-memory-barred turn");
        return deny(homeWriteDenialReason(reason));
      }
      // What the checks above judged is not what would be opened.
      if (callNamesAmbiguousPath(call, config.workspaceDir)) {
        log.warn({ key: sessionKey, tool: call.name, bar: reason }, "Blocked a path that does not name one file on a private-memory-barred turn");
        return deny(AMBIGUOUS_PATH_DENIAL);
      }
      // Everything else: the group path policy the shell sandbox enforces,
      // so the file tools cannot reach what the shell cannot (the config
      // file, secrets/, the keychains, anything outside the workspace).
      // An unsandboxed group keeps the guards above and nothing more.
      const group = groupAccessFor(reason, sessionKey, accessFor, steering);
      if (group?.access.files.everywhere) return ALLOW;
      const policy = groupPolicy(group?.access.files, dataCtx.dataDirs, group?.key, undefined, ownTempDirFor(reason, ownGroup ?? sessionKey));
      const denial = callGroupPathDenial(call, config.workspaceDir, policy);
      if (!denial) return ALLOW;
      noteCall(`${call.name} ${toolPathOf(call.input)}`.trim());
      log.warn({ key: sessionKey, tool: call.name, bar: reason }, "Blocked a file-tool call outside the group path policy");
      return deny(groupPathDenialReason(denial, policy.tempDir));
    }
    log.warn(
      { key: sessionKey, tool: call.name, bar: reason },
      isShell ? "Blocked Bash on a private-memory-barred turn" : "Blocked access to private memory",
    );
    return deny(isShell ? privateMemoryBashDenial(reason) : privateMemoryDenialReason(reason));
  };
}

/**
 * {@link privateMemoryGate} as the Claude PreToolUse entry: one entry, one
 * hook, `onFailure: "block"` (by default a callback that throws lets the tool
 * call through, and under bypassPermissions nothing else stops it; a security
 * guard must deny instead, so a crash here blocks the call). Same parameters
 * as the gate.
 */
export function privateMemoryGuardHooks(
  sessionKey: string | undefined,
  bar: (agentId?: string) => PrivateMemoryBar | null,
  pluginDirs: () => readonly string[] = () => [],
  groupAccess: BarredGroupAccessFor = () => undefined,
  scopedCallerKey: (agentId?: string) => string | undefined = () => undefined,
  noteCall: (text: string) => void = () => {},
  taskGroup?: { key: string | undefined },
) {
  return asPreToolUseHook(privateMemoryGate(sessionKey, bar, pluginDirs, groupAccess, scopedCallerKey, noteCall, taskGroup));
}

/**
 * The group whose access governs this barred turn, or `undefined` when
 * the turn gets the default policy (no extras, sandboxed).
 *
 * - `group-session`: the session IS the group, so its own key decides.
 * - `summoned-turn`: the session key is the owner's `dm:` key and says nothing
 *   about who is steering. The key comes from `scopedCallerKey`, the same
 *   resolution session-scoped MCP tools are judged by (`Agent.scopedCallerKey`
 *   over `scopedCallerKeyFor`), and counts only when it names exactly one
 *   group. {@link MIXED_AUDIENCE_KEY} (several groups, or a group plus the
 *   owner's DM), the session's own key (no group attributable at this instant)
 *   and no key at all fail closed: the default policy, less what any of the
 *   groups in the turn is denied (asked for under {@link MIXED_AUDIENCE_KEY}).
 *
 * Both getters are read per call. A missing access is the default, never a
 * throw: a guard that throws on a barred turn is the wrong failure mode.
 */
function groupAccessFor(
  reason: PrivateMemoryBar,
  sessionKey: string | undefined,
  accessOf: (groupKey: string) => BarredGroupAccess | undefined,
  scopedCallerKey: () => string | undefined,
): { key?: string; access: BarredGroupAccess } | undefined {
  if (!sessionKey) return undefined;
  const key = groupKeyFor(reason, sessionKey, scopedCallerKey);
  if (!key) {
    // No group's directories or shell, but each one's limits: a turn two
    // groups share may not be a way past what one of them is denied.
    const shared = accessOf(MIXED_AUDIENCE_KEY);
    return shared && { access: {
      files: { everywhere: false, read: [], write: [], deny: shared.files.deny, checked: shared.files.checked },
      shell: shared.shell === "off" ? "off" : "sandboxed",
      localhost: false, outside: shared.outside, privateMemory: "blocked", mcpServers: shared.mcpServers, ownerEquivalent: false,
      tomoToolsDeny: shared.tomoToolsDeny, fileWrite: shared.fileWrite, memory: shared.memory,
    } };
  }
  const access = accessOf(key);
  return access ? { key, access } : undefined;
}

/**
 * May this tool call use an Allow-once grant? Only the main agent's own FILE
 * TOOL calls (Read, Write, Edit, Grep, Glob, ...), never the shell.
 *
 * Bash is out entirely, foreground included: a sandbox profile is inherited by
 * every process the command starts, and a child that detaches (`setsid`,
 * `nohup … &`, a daemonizing tool) keeps running, with the grant, after the
 * turn has ended, where neither the turn's end nor a revoke can reach it. A
 * file-tool call is one operation in this process and ends with the call.
 * A subagent (the call's `caller` has an `agentId`; for Claude, the hook input
 * carries `agent_id`) is not the turn the owner answered. Always-allow grants are config, and reach both.
 */
export function callMayUseOnceGrants(call: ToolCall): boolean {
  // A subagent made the call exactly when the caller has an id; an agent type
  // alone is the main thread of an agent session.
  if (call.caller?.agentId !== undefined) return false;
  return call.kind !== "shell";
}

/** {@link callMayUseOnceGrants} for a Claude PreToolUse payload (a truthy `agent_id`: a subagent). */
export function mayUseOnceGrants(input: { tool_name: string; tool_input: unknown; agent_id?: string }): boolean {
  return callMayUseOnceGrants(claudeToolCall(input.tool_name, input.tool_input, input.agent_id ? { agentId: input.agent_id } : undefined));
}

/**
 * The ONE group a barred turn is attributable to, or `undefined` (see
 * {@link groupAccessFor} for the rules). Exported for `request_permission`,
 * which must ask on behalf of exactly the group whose policy the guard will
 * then apply.
 */
export function groupKeyFor(
  reason: PrivateMemoryBar,
  sessionKey: string | undefined,
  scopedCallerKey: () => string | undefined,
): string | undefined {
  if (!sessionKey) return undefined;
  if (reason !== "summoned-turn") return sessionKey;
  const steering = scopedCallerKey();
  if (!steering || steering === sessionKey || steering === MIXED_AUDIENCE_KEY) return undefined;
  return steering;
}

/**
 * The path a file tool was pointed at, for the trigger line on a permission
 * card. Read from the raw input, in this order whatever the tool: the kind's
 * normalized path is one field per tool (a notebook's `notebook_path`, a
 * search's `path`), and this line has always taken the first of the three.
 */
function toolPathOf(toolInput: unknown): string {
  const ti = toolInput && typeof toolInput === "object" ? toolInput as Record<string, unknown> : {};
  const p = ti.file_path ?? ti.notebook_path ?? ti.path;
  return typeof p === "string" ? p : "";
}

/**
 * May this barred turn SHIP `path` as an attachment (`MEDIA:` / `STICKER:`)?
 * True when it must be dropped. The attachment is a read — the channel opens
 * the file and puts it in the chat — so a sandboxed group is held to the same
 * read policy as its file tools (allowed roots and extras, minus the permanent
 * denies); an unsandboxed group to the private-memory, other-group and
 * permanent denies alone. Used by reply delivery and by direct sends; the tool guard judges
 * `send_message` the same way.
 */
export function attachmentBarredFor(
  path: string,
  bar: PrivateMemoryBar,
  sessionKey: string,
  scopedCallerKey: () => string | undefined,
  accessOf: (groupKey: string) => BarredGroupAccess | undefined,
): boolean {
  if (isAmbiguousPath(expandTilde(path), config.workspaceDir)) return true;
  if (isPrivateAttachmentPath(path)) return true;
  // Another group's memory folder, as the tool guard refuses a read of it:
  // what a turn may not read it may not ship either, sandboxed or not.
  const ownGroup = groupKeyFor(bar, sessionKey, scopedCallerKey);
  const ownGroupDir = ownGroup ? groupMemoryDir(ownGroup) : undefined;
  const groupCtx = { cwd: config.workspaceDir, memoryDir: MEMORY_DIR, ownGroupDir, otherGroupDirs: otherGroupMemoryDirs(MEMORY_DIR, ownGroupDir) };
  if (isOtherGroupMemoryAccess("Read", { file_path: path }, groupCtx)) return true;
  const group = groupAccessFor(bar, sessionKey, accessOf, scopedCallerKey);
  // A part of memory the group's policy does not open, as the file tools refuse it.
  if (group && memoryPathHidden(path, group.access.memory, ownGroupDir)) return true;
  if (group?.access.files.everywhere) return false;
  return groupPathDenial("Read", { file_path: expandTilde(path) }, config.workspaceDir, groupPolicy(group?.access.files, undefined, group?.key, undefined, ownTempDirFor(bar, ownGroup))) !== null;
}

/** Is `path` the folder `rel` under memory/, named as it is or by its real location, and no link itself (or not made yet)? */
function isMemoryFolderItself(path: string, rel: string): boolean {
  try {
    const dir = join(MEMORY_DIR, rel);
    const real = join(realpathSync(MEMORY_DIR), rel);
    const named = resolve(config.workspaceDir, expandTilde(path));
    if (named !== dir && named !== real) return false;
    return lstatSync(dir, { throwIfNoEntry: false }) === undefined || realpathSync(dir) === real;
  } catch { return false; }
}

/**
 * For `request_permission`: is the (resolved) `path` already within the
 * group's reach for `access`, never grantable to any group, or worth asking
 * the owner about? Judged by the same policy the guard applies, so "already
 * allowed" means the next call really succeeds and "ask" means it really
 * would not. `onItsOwnSession`: not summoned; the two differ in their temp
 * directories.
 */
export function assessGroupPermission(groupAccess: BarredGroupAccess | undefined, path: string, access: "read" | "write", groupKey?: string, onItsOwnSession = false): PermissionAssessment {
  // Another group's memory folder, before anything else: the file tools
  // refuse it whatever the group's settings (the guard's other-group check runs
  // before its unsandboxed one), a sandboxed shell's profile denies it, and
  // no grant changes either. Without a group key no folder is the turn's own.
  const ownGroupDir = groupKey ? groupMemoryDir(groupKey) : undefined;
  const groupCtx = { cwd: config.workspaceDir, memoryDir: MEMORY_DIR, ownGroupDir, otherGroupDirs: otherGroupMemoryDirs(MEMORY_DIR, ownGroupDir) };
  // The own folder itself, where it really is (not a link to somewhere else),
  // is not another group's, though the guard refuses naming it whole.
  const isOwnDir = ownGroupDir !== undefined && isMemoryFolderItself(path, ownGroupDir);
  if (!isOwnDir && isOtherGroupMemoryAccess(access === "write" ? "Write" : "Read", { file_path: path }, groupCtx)) {
    return { verdict: "never", reason: `${path} is another group chat's memory folder, which no group may be granted` };
  }
  // What the group's own policy closes is not the owner's to open from here: a
  // grant would be written beside a setting that says otherwise.
  if (groupAccess && access === "write" && !groupAccess.fileWrite) {
    return { verdict: "never", reason: "this group chat's policy turns file changes off (fileWrite: false)" };
  }
  if (groupAccess && memoryPathHidden(path, groupAccess.memory, ownGroupDir)) {
    return { verdict: "never", reason: `${path} is in shared memory this group chat's policy does not open (memory.visible / memory.core)` };
  }
  if (groupAccess?.files.everywhere) return { verdict: "allowed" };
  const policy = groupPolicy(groupAccess?.files, undefined, groupKey, undefined, onItsOwnSession ? ownTempDirFor("group-session", groupKey) : undefined);
  // What could never be saved is not put to the owner.
  const problem = groupAccess?.files.checked ? policyPathProblem(path, access, placesFor(config, { deep: true })) : null;
  if (problem) return { verdict: "never", reason: problem.message };
  const never = permanentGrantDenial(path, access, policy, { workspaceDir: config.workspaceDir, tomoHome: config.tomoHome });
  if (never) return { verdict: "never", reason: never };
  const denial = groupPathDenial(access === "write" ? "Write" : "Read", { file_path: path }, config.workspaceDir, policy);
  return denial === null ? { verdict: "allowed" } : { verdict: "ask" };
}

/** The temp directory of a group's own session or task (null: none could be made); undefined on a summoned turn, which has the shared ones. */
function ownTempDirFor(bar: PrivateMemoryBar, groupKey: string | undefined): string | null | undefined {
  return bar === "group-session" ? groupKey === undefined ? null : groupTempDir(groupKey) : undefined;
}

/** The group path policy for this turn, from config and the group's directories. */
export function groupPolicy(
  files: Pick<BarredGroupAccess["files"], "read" | "write"> & Partial<BarredGroupAccess["files"]> | undefined,
  dataDirs: readonly string[] = harnessDataDirs(),
  groupKey?: string,
  /** For the shell: with it given, the policy denies every group's memory
   *  folder but `ownGroupKey`'s (all of them when it is undefined). The
   *  file tools judge other groups' folders in the guard instead. */
  shell?: { ownGroupKey: string | undefined; localhost?: boolean; readOnly?: boolean; memory?: MemoryView },
  /** {@link ownTempDirFor}. */
  ownTempDir?: string | null,
): GroupPathPolicy {
  const policy = groupPathPolicy({
    workspaceDir: config.workspaceDir,
    privateDir: PRIVATE_MEMORY_DIR,
    homeSceneDir: HOME_SCENE_DIR,
    tomoHome: config.tomoHome,
    dataDirs,
    ...(files ? { entry: { extraRead: files.read, extraWrite: files.write, deny: files.deny ?? [] } } : {}),
    ...(files?.checked ? { checked: placesFor(config) } : {}),
    groupKey,
    ...(ownTempDir !== undefined ? { ownTempDir } : {}),
    ...(shell?.readOnly ? { readOnly: true } : {}),
    ...(shell?.memory && !seesAllMemory(shell.memory) ? { memoryView: {
      memoryDir: MEMORY_DIR,
      keepDirs: shell.memory.visible === "all" ? "all" as const
        : [...shell.memory.visible.map((folder) => join(MEMORY_DIR, folder)), ...(shell.ownGroupKey !== undefined ? [join(MEMORY_DIR, groupMemoryDir(shell.ownGroupKey))] : [])],
      keepCore: shell.memory.core,
    } } : {}),
    ...(shell ? {
      groupsMemoryDir: join(MEMORY_DIR, GROUPS_MEMORY_SUBDIR),
      ...(shell.ownGroupKey !== undefined ? { ownGroupMemoryDir: join(MEMORY_DIR, groupMemoryDir(shell.ownGroupKey)) } : {}),
    } : {}),
  });
  return shell?.localhost ? { ...policy, localhost: true } : policy;
}

/**
 * A `Bash` tool input with its `command` rewritten to run sandboxed, or `null`
 * to fall back to withholding the shell.
 *
 * The rest of the input is carried through unchanged (`description`, `timeout`,
 * `run_in_background`): the CLI validates `updatedInput` against the tool's full
 * schema and drops a rewrite that fails it, so returning `{ command }` alone
 * would quietly lose whichever other fields the model set.
 *
 * A non-string `command` returns `null` rather than being coerced — a shape this
 * code does not recognise is a shape it cannot prove it has sandboxed.
 */
export function sandboxedBashInput(
  toolInput: unknown,
  // Required, not optional: this is the production entry point, and the
  // foreign-hook scan is a security check. An optional parameter would let a
  // refactor drop the scan and leave the suite green; a required one makes
  // that a type error.
  scan: { settingsFiles: readonly string[]; pluginDirs: readonly string[] },
  /** The group path policy the profile enforces. Required for the same reason. */
  policy: GroupPathPolicy,
): Record<string, unknown> | null {
  return sandboxedShellInput(claudeToolCall("Bash", toolInput), scan, policy)?.input ?? null;
}

/**
 * {@link sandboxedBashInput} on a `ToolCall`: the complete replacement input
 * and the command it wraps, or `null` to withhold the shell.
 *
 * The command is the call's normalized `command` (set only when the runtime
 * sent a string: never coerced). The replacement is every field of the RAW
 * input, copied, with the wrapped line under `command`, the field the Bash
 * tool reads it from: a runtime whose shell tool names that field otherwise
 * has to say so before this rewrite is of use to it. A raw input that is not
 * an object cannot be copied, so it gets no rewrite either.
 */
function sandboxedShellInput(
  call: ToolCall,
  scan: { settingsFiles: readonly string[]; pluginDirs: readonly string[] },
  policy: GroupPathPolicy,
): { input: Record<string, unknown>; original: string } | null {
  if (call.kind !== "shell" || typeof call.command !== "string") return null;
  if (!call.input || typeof call.input !== "object") return null;
  const command = sandboxedBashCommand(call.command, policy, scan);
  return command === null ? null : { input: { ...(call.input as Record<string, unknown>), command }, original: call.command };
}

/**
 * Would attaching `p` surface private memory? For the outbound side, where the
 * caller has already decided the turn is barred.
 *
 * Shares {@link landsInPrivate} with the tool guard — lexical containment, the
 * `..`-anywhere-under-memory rule, AND the symlink-resolved comparison, so a
 * link parked under a public directory that points into private/ is caught by
 * the path it really opens rather than the one it is spelled with. The two
 * sides of the fence must answer the same question the same way, or the model
 * learns that what it cannot read it can still send.
 */
export function isPrivateAttachmentPath(p: string): boolean {
  // `~` expanded first: `path.resolve` does not, so `~/.tomo/workspace/memory/
  // private/x` resolved to `<ws>/~/.tomo/…` and passed — while the iMessage
  // sticker sender expands it and opens the real file.
  const path = expandTilde(p);
  if (landsInPrivate(path, { cwd: config.workspaceDir, memoryDir: MEMORY_DIR, privateDir: PRIVATE_MEMORY_DIR })) return true;
  // Tomo's data/ is barred the same way (transcripts, the usage ledger), and
  // so is every other permanent deny of the group path policy (secrets/, the
  // config file and the rest of Tomo's home, the keychains, ~/.ssh): what no
  // group turn may read, no group turn may ship as an attachment either.
  const policy = groupPolicy(undefined);
  const denies = [...harnessDataDirs(), ...policy.denyDirs];
  if (denies.some((dir) => landsInPrivate(path, { cwd: config.workspaceDir, memoryDir: dir, privateDir: dir }))) return true;
  return groupPathDenial("Read", { file_path: path }, config.workspaceDir, { ...policy, readDirs: ["/"], writeDirs: [], unresolvable: undefined }) !== null;
}
