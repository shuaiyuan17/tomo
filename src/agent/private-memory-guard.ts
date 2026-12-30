// Group-session / summoned-turn guard for memory/private/.
import { config } from "../config.js";
import { log } from "../logger.js";
import { HOME_SCENE_DIR, MEMORY_DIR, PRIVATE_MEMORY_DIR, PRIVATE_MEMORY_SUBDIR } from "../workspace/index.js";
import { sandboxedBashCommand } from "./bash-sandbox.js";
import { MIXED_AUDIENCE_KEY } from "./audience.js";
import { loadedSettingsFiles } from "./setting-sources.js";
import { barredSearch, callIsBarredSearch, callIsHomeWrite, callNamesAmbiguousPath, callReachesHarnessData, callReachesOtherGroupMemory, callReachesPrivateMemory, isHarnessDataAccess, isHomeWrite, isOtherGroupMemoryAccess, isPrivateMemoryAccess, otherGroupMemoryDirs, SEARCH_TOOLS, SEND_MESSAGE_TOOL, attachmentPathsIn, effectiveSearchRoot, isSendMessageCall, messageOf } from "./private-memory-access.js";
import { GROUPS_MEMORY_SUBDIR, groupMemoryDir, isMemoryPathVisible, seesAllMemory } from "../workspace/memory-index.js";
export { barredSearch, isHarnessDataAccess, isHomeWrite, isPrivateMemoryAccess, SEARCH_TOOLS, SEND_MESSAGE_TOOL };
import { lstatSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { leadsToThisMachine } from "./local-address.js";
import { abs, foldPath, isAmbiguousPath, isInside, realResolve } from "./permission-paths.js";
import { landsInPrivate } from "./private-memory-reach.js";
import { expandTilde } from "./bash-write-targets.js";
import { callGroupPathDenial, groupPathDenial, groupPathDenialReason, groupPathPolicy, permanentGrantDenial, reachesTomoHome, type GroupPathPolicy } from "./group-fs-policy.js";
import { SHELF_DIR } from "../shelf/files.js";
import { PROJECT_FILES_DIR } from "../spaces/files.js";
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

/**
 * Why the turn in flight may not reach `memory/private/`, or `null`. A group
 * session is barred for life; a `dm:` session only for a summoned turn, which
 * any participant of the summoned group can steer.
 */
export type PrivateMemoryBar = "group-session" | "summoned-turn";

/**
 * The one place the bar is decided: the tool gate, the outbound `MEDIA:`
 * checks, the memory and permission tools all ask here, so none ends up open
 * while the others are shut. Takes `isGroup`, not the key, to stay key-agnostic.
 */
export function privateMemoryBarFor(
  isGroup: boolean,
  isOwnAudienceTurn?: () => boolean,
  /** A `groupFullAccess` group's turn (`SessionAccess.fullAccessGroup`): no bar at all. */
  fullAccess?: () => boolean,
): PrivateMemoryBar | null {
  if (fullAccess?.()) return null;
  if (isGroup) return "group-session";
  if (isOwnAudienceTurn && !isOwnAudienceTurn()) return "summoned-turn";
  return null;
}

/** Denial text for a group session: the session is barred for its lifetime. */
export const PRIVATE_MEMORY_GROUP_DENIAL =
  `\`memory/${PRIVATE_MEMORY_SUBDIR}/\` is DM-only and not accessible from group sessions. Scans rooted at \`memory/\` are also blocked — use Read on a specific public memory file.`;

/**
 * Names the reason and the way round it, so the model says why instead of
 * retrying another spelling. Does not say whether the file exists.
 */
export const PRIVATE_MEMORY_SUMMONED_DENIAL =
  `\`memory/${PRIVATE_MEMORY_SUBDIR}/\` is unavailable during a summoned turn. This turn's messages come from a group summoned into this session (or span several audiences), so the owner's private memory is not readable from it — the session key says "private DM", but a group is steering. Scans rooted at \`memory/\` are blocked for the same reason: use Read on a specific public memory file, or ask again in the owner's own DM (\`/dismiss\` ends the summon).`;

/**
 * Tomo's own state, barred on a barred turn: `<tomoHome>/data/`, the sessions
 * dir (relocatable), and each named profile's on-disk Claude login.
 */
export function harnessDataDirs(): string[] {
  const dirs = new Set<string>();
  if (config.tomoHome) dirs.add(join(config.tomoHome, "data"));
  if (config.sessionsDir) dirs.add(config.sessionsDir);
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

/** Denial text for a write into Tomo's home on a barred turn: a group may read the scene, not change it. */
export function homeWriteDenialReason(bar: PrivateMemoryBar): string {
  return `\`home/\` (your home, the room the owner sees in the web UI) can only be changed from the owner's own conversation. ${bar === "group-session"
    ? "This is a group session: you may read the scene, not write it."
    : "This turn's messages come from a group summoned into this session, so the home is read-only for it; ask again in the owner's own DM."}`;
}

/**
 * Why the shell is withheld when its `sandbox-exec` wrap cannot be built (a
 * malformed input, or `sandboxedBashCommand` returning null). A command-text
 * filter cannot stand in: any interpreter assembles a path the text never
 * spells (`node -e '…readFileSync("mem"+"ory/pri"+"vate/x")'`). Withhold, never
 * run unsandboxed.
 */
export const PRIVATE_MEMORY_BASH_WITHHELD =
  `The Bash tool is not available on this turn. It normally runs inside a \`sandbox-exec\` profile that makes \`memory/${PRIVATE_MEMORY_SUBDIR}/\` unreadable at the kernel level, but that sandbox could not be set up on this host — and an unsandboxed shell is not offered as a substitute, because no filter over command text can scope a shell away from a directory (any interpreter can assemble a path the text never spells). Use Read on a named public file (MEMORY.md is already in your prompt), or Glob/Grep outside the memory tree.`;

/** Denial text for a web fetch of a service on this machine, for a group whose policy has `localhost` off. */
export const LOCAL_FETCH_DENIAL =
  "This group's policy keeps it away from services on this machine, and this address leads to one (or could not be looked up).";

/**
 * A web fetch of a group with `localhost` off. Claude's tool follows a redirect
 * only on the same host and port, so it is judged by the address; OpenCode's
 * follows any, so it is refused and curl in the sandboxed shell fetches.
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

/** The `tomo-internal` tool `call` is, by its name there, or undefined. */
export function tomoToolOf(call: ToolCall): string | undefined {
  return call.kind === "mcp" && call.server === BUILT_IN_MCP_SERVER ? call.tool : undefined;
}

/**
 * Why a group's policy refuses this call outright (`fileWrite: false`, a tool in
 * `tomoTools.deny`), or null. A task's own reporting tools are never refused:
 * they are how it ends.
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
 * Is `path` in memory/ but outside `view`, by its name or where it really
 * leads? Compared folded. `ownGroupDir`, the turn's own folder, is always seen.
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
 * The paths a file-tool call names, for {@link memoryPathHidden}. A search is
 * judged by the directory it really walks (an absolute Glob pattern replaces `path`).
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
 * Does a search walk part of memory `view` hides? Its root at or above memory/
 * walks every folder, so with any limit it is refused. A list shows names only
 * and is judged by its root alone (pathsOfCall).
 */
function searchWalksHiddenMemory(call: ToolCall, view: MemoryView): boolean {
  if (seesAllMemory(view) || (call.kind !== "glob" && call.kind !== "grep")) return false;
  const root = expandTilde(effectiveSearchRoot(call, config.workspaceDir));
  const real = realResolve(root, config.workspaceDir, true);
  const memory = [MEMORY_DIR, realResolve(MEMORY_DIR, config.workspaceDir, true)].filter((r): r is string => r !== null);
  return [abs(root, config.workspaceDir), ...(real === null ? [] : [real])].some((dir) => memory.some((m) => isInside(m, dir)));
}

/** Why the shell is gone when the group path policy itself cannot be established, then why this turn is barred. */
export function groupShellUnresolvableDenial(cause: string, bar: PrivateMemoryBar): string {
  return `The Bash tool is not available on this turn: the sandbox for this turn cannot be established (${cause}). An unsandboxed shell is not offered instead.\n\n${privateMemoryDenialReason(bar)}`;
}

/** Why the shell is gone, then why this turn is barred (and the way round). */
export function privateMemoryBashDenial(bar: PrivateMemoryBar): string {
  return `${PRIVATE_MEMORY_BASH_WITHHELD}\n\n${privateMemoryDenialReason(bar)}`;
}

/** The SDK's `Monitor` tool: a shell (or WebSocket) streaming lines back, past the turn's end. */
export const MONITOR_TOOL = "Monitor";

/**
 * Tools refused outright on a barred turn, or null. `Monitor` is a shell the
 * Bash arm never sees; `Workflow` runs a script of subagents; the schedulers
 * fire a later turn with no audience, which on a `dm:` session resolves to the
 * owner's scope (`schedule_create` records the caller's); the worktree tools
 * run git, and the hooks the repository names, outside the sandbox.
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

/** A subagent with its own worktree: the CLI runs git for it outside the sandbox. */
function asksForWorktree(call: ToolCall): boolean {
  return call.kind === "subagent" && !!call.input && typeof call.input === "object"
    && (call.input as { isolation?: unknown }).isolation !== undefined;
}

/** Denial text for {@link asksForWorktree}. */
export const WORKTREE_DENIAL =
  "Not available on this turn: an isolated subagent has its worktree made by git outside the sandbox. Start the subagent without `isolation`, or run `git worktree add` in the shell.";

/**
 * The guard that keeps DM-only memory from a turn not entitled to it, as a
 * {@link ToolGate}. PreToolUse denies bypass canUseTool, so it holds under
 * bypassPermissions. `bar` is read on every call: a `dm:` session's entitlement
 * changes turn to turn while a group is summoned.
 *
 * Rules read the call's normalized fields; `name` and raw `input` only for the
 * tools refused by name, a `send_message`'s text, the permission card's path
 * and the rewrite. While barred the shell is rewritten into a `sandbox-exec`
 * profile (`bash-sandbox.ts`), returned without a permission decision so the
 * other guards still run and any deny wins; withheld only when the wrap cannot
 * be built. Subagents inherit the session's hooks, so this also covers them
 * (`agentProfileGuardHooks` fails open for a type with no profile).
 */
export function privateMemoryGate(
  sessionKey: string | undefined,
  bar: (agentId?: string) => PrivateMemoryBar | null,
  pluginDirs: () => readonly string[] = () => [],
  /** `once`: may this call use the session's Allow-once grants ({@link callMayUseOnceGrants}). */
  groupAccess: BarredGroupAccessFor = () => undefined,
  scopedCallerKey: (agentId?: string) => string | undefined = () => undefined,
  /** Told of each sandboxed command and each refused file-tool call, for a later
   *  permission card's trigger line. Decides nothing. */
  noteCall: (text: string) => void = () => {},
  /** On a task: the group whose memory folder is its own (a task key names no
   *  group). Access is still looked up under the session key (`taskAccess`). */
  taskGroup?: { key: string | undefined },
): ToolGate {
  const ctx = { cwd: config.workspaceDir, memoryDir: MEMORY_DIR, privateDir: PRIVATE_MEMORY_DIR };
  const homeCtx = { cwd: config.workspaceDir, homeDir: HOME_SCENE_DIR };
  const dataCtx = { cwd: config.workspaceDir, dataDirs: harnessDataDirs() };
  const searchCtx = { cwd: config.workspaceDir, barredDirs: [PRIVATE_MEMORY_DIR, ...dataCtx.dataDirs] };
  // The settings files the query loads (setting-sources.ts), for the scan for
  // a foreign PreToolUse hook that could undo the sandbox rewrite.
  const settingsFiles = loadedSettingsFiles(config.workspaceDir);
  // A gate that throws refuses the call (`onFailure: "block"`).
  return (call: ToolCall): GateDecision | Promise<GateDecision> => {
    // `bar()` first: it is a map lookup, the predicates below hit the disk. A
    // subagent is judged by the turn that started it (subagent-audiences.ts).
    const agentId = call.caller?.agentId;
    const reason = bar(agentId);
    if (!reason) return ALLOW;
    const steering = (): string | undefined => scopedCallerKey(agentId);
    const ownGroupFor = (why: PrivateMemoryBar): string | undefined =>
      why === "group-session" && taskGroup ? taskGroup.key : groupKeyFor(why, sessionKey, steering);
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
      // `unsandboxed` is full trust: the file-tool denials below still fire,
      // but the shell can read the same paths, private memory included.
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
      // The turn's own group (on a dm: session, the summoned one), whose
      // memory folder the profile leaves readable.
      const ownGroup = ownGroupFor(reason);
      const shellPolicy = groupPolicy(group?.access.files, dataCtx.dataDirs, group?.key, { ownGroupKey: ownGroup, localhost: group?.access.localhost === true, readOnly: group?.access.fileWrite === false, ...(group ? { memory: group.access.memory } : {}) }, ownTempDirFor(reason, ownGroup ?? sessionKey));
      const sandboxed = sandboxedShellInput(call, {
        settingsFiles,
        pluginDirs: pluginDirs(),
      }, shellPolicy);
      // The cause by name, as the file tools give it; sandboxedBashCommand logged it once.
      if (!sandboxed && shellPolicy.unresolvable) return deny(groupShellUnresolvableDenial(shellPolicy.unresolvable, reason));
      if (sandboxed) {
        noteCall(sandboxed.original);
        log.info(
          { key: sessionKey, tool: call.name, bar: reason },
          "Sandboxed Bash on a private-memory-barred turn",
        );
        return { allow: true, rewrite: sandboxed.input };
      }
    } else if (!callReachesPrivateMemory(call, ctx)) {
      // Rooted at, inside or above a barred dir is refused whatever the pattern.
      if (callIsBarredSearch(call, searchCtx)) {
        log.warn({ key: sessionKey, tool: call.name, bar: reason }, "Blocked a search over a barred directory");
        return deny(barredSearchDenialReason(reason));
      }
      const ownGroup = ownGroupFor(reason);
      const ownGroupDir = ownGroup ? groupMemoryDir(ownGroup) : undefined;
      const groupCtx = { cwd: config.workspaceDir, memoryDir: MEMORY_DIR, ownGroupDir, otherGroupDirs: otherGroupMemoryDirs(MEMORY_DIR, ownGroupDir) };
      if (callReachesOtherGroupMemory(call, groupCtx)) {
        log.warn({ key: sessionKey, tool: call.name, bar: reason }, "Blocked access to another group's memory folder");
        return deny(OTHER_GROUP_MEMORY_DENIAL);
      }
      if (limits && (searchWalksHiddenMemory(call, limits.memory) || pathsOfCall(call).some((p) => memoryPathHidden(p, limits.memory, ownGroupDir)))) {
        log.warn({ key: sessionKey, tool: call.name, bar: reason }, "Blocked a part of memory this group's policy does not open");
        return deny(HIDDEN_MEMORY_DENIAL);
      }
      if (callReachesHarnessData(call, dataCtx)) {
        log.warn({ key: sessionKey, tool: call.name, bar: reason }, "Blocked access to Tomo's data directory on a private-memory-barred turn");
        return deny(harnessDataDenialReason(reason));
      }
      if (callIsHomeWrite(call, homeCtx)) {
        log.warn({ key: sessionKey, tool: call.name, bar: reason }, "Blocked a write to the home on a private-memory-barred turn");
        return deny(homeWriteDenialReason(reason));
      }
      // What the checks above judged is not what would be opened.
      if (callNamesAmbiguousPath(call, config.workspaceDir)) {
        log.warn({ key: sessionKey, tool: call.name, bar: reason }, "Blocked a path that does not name one file on a private-memory-barred turn");
        return deny(AMBIGUOUS_PATH_DENIAL);
      }
      // The path policy the shell sandbox enforces, so the file tools cannot
      // reach what the shell cannot. An unsandboxed group stops at the guards above.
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
 * {@link privateMemoryGate} as the Claude PreToolUse entry, `onFailure: "block"`:
 * by default a throwing callback lets the call through, and under
 * bypassPermissions nothing else would stop it.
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
 * The group whose access governs this barred turn, or `undefined` for the
 * default policy. A group session: its own key. A summoned turn: the steering
 * key from `scopedCallerKey`, only when it names exactly one group; mixed
 * audiences, the session's own key or none fail closed to the default policy
 * less every involved group's denies (asked under {@link MIXED_AUDIENCE_KEY}).
 * A missing access is the default, never a throw.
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
    // No group's directories or shell, but each one's limits: a shared turn
    // is no way past what one of them is denied.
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
 * May this call use an Allow-once grant? Only the main agent's file-tool calls.
 * Never the shell: a child that detaches keeps the sandbox, and the grant, past
 * the turn's end and any revoke. Never a subagent: it is not the turn the owner
 * answered. Always-allow grants are config and reach both.
 */
export function callMayUseOnceGrants(call: ToolCall): boolean {
  // An agent type without an id is the main thread of an agent session.
  if (call.caller?.agentId !== undefined) return false;
  return call.kind !== "shell";
}

/** {@link callMayUseOnceGrants} for a Claude PreToolUse payload (a truthy `agent_id`: a subagent). */
export function mayUseOnceGrants(input: { tool_name: string; tool_input: unknown; agent_id?: string }): boolean {
  return callMayUseOnceGrants(claudeToolCall(input.tool_name, input.tool_input, input.agent_id ? { agentId: input.agent_id } : undefined));
}

/**
 * The one group a barred turn is attributable to, or `undefined` (rules at
 * {@link groupAccessFor}). `request_permission` asks for exactly this group.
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
 * The path on a permission card's trigger line: the first of the three path
 * fields in the raw input, whatever the tool.
 */
function toolPathOf(toolInput: unknown): string {
  const ti = toolInput && typeof toolInput === "object" ? toolInput as Record<string, unknown> : {};
  const p = ti.file_path ?? ti.notebook_path ?? ti.path;
  return typeof p === "string" ? p : "";
}

/**
 * True when this barred turn must drop `path` as an attachment (`MEDIA:` /
 * `STICKER:`). An attachment is a read, so the file tools' read policy applies:
 * an unsandboxed group ships what its file tools may read, the Shelf included,
 * but never private memory, Tomo's state, other groups' memory, a credential
 * ({@link credentialAttachmentPath}) or a file with several hard links
 * ({@link hasSeveralNames}); any other group also keeps the Shelf closed.
 */
export function attachmentBarredFor(
  path: string,
  bar: PrivateMemoryBar,
  sessionKey: string,
  scopedCallerKey: () => string | undefined,
  accessOf: (groupKey: string) => BarredGroupAccess | undefined,
): boolean {
  const expanded = expandTilde(path);
  if (isAmbiguousPath(expanded, config.workspaceDir)) return true;
  if (landsInPrivate(expanded, { cwd: config.workspaceDir, memoryDir: MEMORY_DIR, privateDir: PRIVATE_MEMORY_DIR })) return true;
  if (harnessDataDirs().some((dir) => landsInPrivate(expanded, { cwd: config.workspaceDir, memoryDir: dir, privateDir: dir }))) return true;
  // What a turn may not read it may not ship, sandboxed or not.
  const ownGroup = groupKeyFor(bar, sessionKey, scopedCallerKey);
  const ownGroupDir = ownGroup ? groupMemoryDir(ownGroup) : undefined;
  const groupCtx = { cwd: config.workspaceDir, memoryDir: MEMORY_DIR, ownGroupDir, otherGroupDirs: otherGroupMemoryDirs(MEMORY_DIR, ownGroupDir) };
  if (isOtherGroupMemoryAccess("Read", { file_path: path }, groupCtx)) return true;
  const group = groupAccessFor(bar, sessionKey, accessOf, scopedCallerKey);
  if (group && memoryPathHidden(path, group.access.memory, ownGroupDir)) return true;
  if (group?.access.files.everywhere) return hasSeveralNames(expanded) || credentialAttachmentPath(expanded);
  if (isPrivateAttachmentPath(path)) return true;
  return groupPathDenial("Read", { file_path: expanded }, config.workspaceDir, groupPolicy(group?.access.files, undefined, group?.key, undefined, ownTempDirFor(bar, ownGroup))) !== null;
}

/**
 * Must the web view refuse to copy `path` into its store? A barred turn is
 * judged by the default group policy ({@link isPrivateAttachmentPath}). The
 * owner's own turn may file the Shelf and the workspace, but never private
 * memory (the store is outside `memory/private/`), Tomo's state or a credential.
 */
export function webAttachmentRefused(path: string, barred: boolean): boolean {
  if (barred) return isPrivateAttachmentPath(path);
  const expanded = expandTilde(path);
  if (landsInPrivate(expanded, { cwd: config.workspaceDir, memoryDir: MEMORY_DIR, privateDir: PRIVATE_MEMORY_DIR })) return true;
  if (harnessDataDirs().some((dir) => landsInPrivate(expanded, { cwd: config.workspaceDir, memoryDir: dir, privateDir: dir }))) return true;
  return credentialAttachmentPath(expanded, true);
}

/**
 * For a group whose file tools reach every path: is `path` one it may still not
 * attach? Its shell reads sign-ins, but a file in a group's chat is one message
 * away from anyone in it. Every permanent deny but the Shelf (`secrets/`, the
 * logs, the keychains, Tomo's config and web token), every sign-in directory,
 * and Tomo's home outside the workspace. A sign-in directory that cannot be
 * listed (a link out of it cannot be found) refuses every attachment.
 * `ownersTurn`: the owner's own turn, refused everything only for that, not
 * because what a group may not write cannot be told.
 */
function credentialAttachmentPath(path: string, ownersTurn = false): boolean {
  if (reachesTomoHome(path, config.tomoHome, config.workspaceDir)) return true;
  const policy = groupPolicy({ read: [], write: [], checked: true });
  // The owner's own places a group is kept from, which hold no credential: a file there may be attached by the owner's sessions.
  const owners = [join(config.workspaceDir, SHELF_DIR), join(config.workspaceDir, PROJECT_FILES_DIR)];
  // A group whose policy cannot be told ships nothing. The owner's own turn is no
  // group's: only what is asked here, a read, has to be tellable for it.
  const unresolvable = ownersTurn ? policy.unresolvableRead : policy.unresolvable;
  const open: GroupPathPolicy = { ...policy, readDirs: ["/"], readFiles: [], writeDirs: [], denyDirs: policy.denyDirs.filter((dir) => !owners.includes(dir)), unresolvable };
  return groupPathDenial("Read", { file_path: path }, config.workspaceDir, open) !== null;
}

/**
 * A regular file with more than one name: from a group whose shell can make
 * hard links, it may be another name for a closed file (a sign-in, private
 * memory), which nothing here can tell. Not there: false (nothing is sent).
 * Cannot be examined: true.
 */
export function hasSeveralNames(path: string): boolean {
  try {
    const st = statSync(resolve(config.workspaceDir, expandTilde(path)));
    return st.isFile() && st.nlink > 1;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/** Why attachments were refused, for the model: the hard-link rule named when it is what applies. */
export function attachmentRefusalReason(paths: readonly string[]): string {
  const general = "under `memory/private/`, a secret or sign-in, or outside what this group may read";
  return paths.some(hasSeveralNames)
    ? `${general}; a file with more than one hard link is never attached from a group, as it may be another name for such a file`
    : general;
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
 * For `request_permission`: is `path` already within the group's reach, never
 * grantable, or worth asking about? The guard's own policy, so "allowed" means
 * the next call succeeds. `onItsOwnSession` (not summoned) changes the temp dir.
 */
export function assessGroupPermission(groupAccess: BarredGroupAccess | undefined, path: string, access: "read" | "write", groupKey?: string, onItsOwnSession = false): PermissionAssessment {
  // Another group's memory folder first: the file tools refuse it whatever the
  // group's settings, the profile denies it, and no grant changes either.
  const ownGroupDir = groupKey ? groupMemoryDir(groupKey) : undefined;
  const groupCtx = { cwd: config.workspaceDir, memoryDir: MEMORY_DIR, ownGroupDir, otherGroupDirs: otherGroupMemoryDirs(MEMORY_DIR, ownGroupDir) };
  // The own folder itself (not a link elsewhere) is not another group's.
  const isOwnDir = ownGroupDir !== undefined && isMemoryFolderItself(path, ownGroupDir);
  if (!isOwnDir && isOtherGroupMemoryAccess(access === "write" ? "Write" : "Read", { file_path: path }, groupCtx)) {
    return { verdict: "never", reason: `${path} is another group chat's memory folder, which no group may be granted` };
  }
  // A grant would be written beside a setting that says otherwise.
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
  /** For the shell: deny every group's memory folder but `ownGroupKey`'s. The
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
  return shell?.localhost ? { ...policy, localhost: { closedPorts: tomoListenerPorts() } } : policy;
}

/**
 * Closed to a group's shell even with `localhost` on: Tomo's web server (the
 * pairing route trusts a `Tailscale-User-Login` header that anything on this
 * machine can send, and hands out the owner's token), its metrics, and, with
 * `web.externalOrigin`, the port Tailscale Serve answers that origin on. Serve
 * listens on this machine's tailnet address and sets that header from the
 * connecting node, which for the group's shell is this Mac: the owner's.
 * The profile can only name this machine (`localhost`, which covers its
 * LAN and tailnet addresses too), not the Serve host name, so the port is
 * closed on every address of this machine. Web and metrics are always in the
 * daemon's config, defaults included.
 */
export function tomoListenerPorts(): number[] {
  const ports: Array<number | undefined> = [config.web?.port, config.metrics?.port];
  const origin = config.web?.externalOrigin;
  if (origin) ports.push(originPort(origin));
  return [...new Set(ports.filter((port): port is number => typeof port === "number"))];
}

/** The port an origin is served on: its own, else its scheme's. Undefined for one that does not parse (the config refuses it). */
function originPort(origin: string): number | undefined {
  try {
    const url = new URL(origin);
    if (url.port) return Number(url.port);
    return url.protocol === "https:" ? 443 : url.protocol === "http:" ? 80 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A `Bash` input with `command` rewritten to run sandboxed, or `null` to
 * withhold the shell. The other fields are kept: the CLI drops an
 * `updatedInput` that fails the tool's schema. A non-string `command` is not
 * coerced: a shape this code does not know is one it cannot prove sandboxed.
 */
export function sandboxedBashInput(
  toolInput: unknown,
  // Required, so a refactor that drops the foreign-hook scan is a type error.
  scan: { settingsFiles: readonly string[]; pluginDirs: readonly string[] },
  /** Required for the same reason. */
  policy: GroupPathPolicy,
): Record<string, unknown> | null {
  return sandboxedShellInput(claudeToolCall("Bash", toolInput), scan, policy)?.input ?? null;
}

/**
 * {@link sandboxedBashInput} on a `ToolCall`: every raw input field copied,
 * the wrapped line under `command`, plus the original command. A raw input
 * that is not an object gets no rewrite.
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
 * Would attaching `p` surface private memory (or another permanent deny)? Uses
 * {@link landsInPrivate} like the tool guard: what the model cannot read it
 * must not be able to send.
 */
export function isPrivateAttachmentPath(p: string): boolean {
  // `path.resolve` does not expand `~`, while the iMessage sticker sender does.
  const path = expandTilde(p);
  if (landsInPrivate(path, { cwd: config.workspaceDir, memoryDir: MEMORY_DIR, privateDir: PRIVATE_MEMORY_DIR })) return true;
  // Every permanent deny of the path policy too (data/, secrets/, the keychains, ~/.ssh).
  const policy = groupPolicy(undefined);
  const denies = [...harnessDataDirs(), ...policy.denyDirs];
  if (denies.some((dir) => landsInPrivate(path, { cwd: config.workspaceDir, memoryDir: dir, privateDir: dir }))) return true;
  return groupPathDenial("Read", { file_path: path }, config.workspaceDir, { ...policy, readDirs: ["/"], writeDirs: [], unresolvable: undefined }) !== null;
}
