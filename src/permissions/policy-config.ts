/**
 * `groupPolicies` as the owner writes it, its presets, and the check that
 * refuses settings another one makes untrue (a block beside a way round it, a
 * deny nothing enforces). Pure, no imports (tests/group-policy-config.test.ts),
 * so the web UI runs the same check; the disk comes in as {@link PolicyPlaces}
 * (policy-places.ts), and without it paths are judged as typed: enough to warn
 * while typing, never to save.
 */

export type PolicyShell = "off" | "sandboxed" | "unsandboxed";
export type PolicyPrivateMemory = "blocked" | "not-loaded" | "open";
export type PolicyOutside = "ask" | "refuse";
export type GroupPolicyPreset = "sandboxed" | "work" | "unsandboxed" | "owner" | "qa";

/** A name not here is refused, so a typo cannot leave a tool on (tests/group-tomo-tools.test.ts holds it to the server). */
export const TOMO_TOOL_NAMES = [
  "list_sessions", "send_message", "rename_group_chat", "react_to_message", "edit_message", "unsend_message",
  "schedule_create", "schedule_list", "schedule_enable", "schedule_remove",
  "todo_add", "todo_list", "todo_resolve",
  "memory_list", "memory_read", "memory_search", "memory_write", "memory_str_replace", "memory_append", "memory_move", "memory_delete",
  "task_spawn", "task_progress", "task_transcript", "task_cancel", "task_message", "task_compact", "task_done", "task_needs_owner",
  "pet_status", "pet_hatch", "pet_feed", "pet_play", "pet_sleep",
  "lcm_rollup", "lcm_prune", "list_people", "upsert_person", "recall_conversation",
  "request_permission", "request_credential",
] as const;
export type TomoToolName = (typeof TOMO_TOOL_NAMES)[number];

/** Everything that acts beyond answering in the chat; edits, unsends and reactions can name a message in any chat. */
export const QA_DENIED_TOMO_TOOLS: readonly TomoToolName[] = [
  "send_message", "rename_group_chat", "edit_message", "unsend_message", "react_to_message",
  "schedule_create", "schedule_enable", "schedule_remove", "todo_add", "todo_resolve",
  "memory_write", "memory_str_replace", "memory_append", "memory_move", "memory_delete",
  "task_spawn", "task_message", "task_cancel", "task_compact", "upsert_person",
];

/** Every setting of a group, decided. */
export interface PolicySettings {
  files: { read: string[]; write: string[]; deny: string[] };
  shell: PolicyShell;
  /** The shell may connect to services on this machine. */
  localhost: boolean;
  /** The shell may open apps, send Apple Events (AppleScript) and capture the screen. */
  apps: boolean;
  privateMemory: PolicyPrivateMemory;
  /** A request for something outside the policy: put to the owner, or refused. */
  outside: PolicyOutside;
  /** The MCP servers the group may use, as listed; `"all"` with an unsandboxed shell, which nothing holds back. */
  mcpServers: "all" | string[];
  /** The group's own chat may start and manage sub-sessions, which work within the group's limits (permissions/group-policy.ts). */
  subsessions: boolean;
  /** Tomo's own tools turned off: not offered to the session, and refused if called. */
  tomoToolsDeny: string[];
  /** The file tools may write (Write, Edit, NotebookEdit); false also leaves the sandboxed shell only its temp directory to write. */
  fileWrite: boolean;
  /** Folders under memory/ as written, without a trailing slash. The group's own folder under groups/ is always in. */
  memory: { visible: "all" | string[]; core: boolean };
}

/** One group's entry, as written: a preset, settings over it, or both. */
export interface GroupPolicyEntry {
  preset?: GroupPolicyPreset;
  files?: { read?: string[]; write?: string[]; deny?: string[] };
  shell?: PolicyShell;
  localhost?: boolean;
  apps?: boolean;
  privateMemory?: PolicyPrivateMemory;
  outside?: PolicyOutside;
  mcpServers?: string[];
  subsessions?: boolean;
  /** Names the check holds to {@link TOMO_TOOL_NAMES}. */
  tomoTools?: { deny?: string[] };
  fileWrite?: boolean;
  memory?: { visible?: string[]; core?: boolean };
  /** Spending, not access: a day's cap at list price, the owner's day; past it one short reply and no turn. */
  budget?: { dailyUsd?: number };
  /** The model the group runs on when no `/model` has been set in it: a Claude alias or id. */
  model?: string;
  /** Delivery, not access: the group's own session speaks in its chat only through `send_message`; its reply text is never posted (permissions/group-policy.ts). */
  strictDelivery?: boolean;
  /** "Always allow" records by grant id. Provenance only; the paths in `files` are what counts. */
  grants?: Record<string, { path: string; access: "read" | "write"; requestId?: string; at?: string }>;
  /** Never in the file (its schema refuses it): set at a start when a deny could not be held (config-group-policies.ts). No shell, no file tools. */
  closed?: boolean;
}

/** What a preset sets: everything but the lists an entry names itself. */
export type PresetSettings = Readonly<Omit<PolicySettings, "files" | "mcpServers" | "tomoToolsDeny" | "memory">> & { tomoToolsDeny: readonly string[] };

const BOXED = { shell: "sandboxed", localhost: false, apps: false, privateMemory: "blocked", outside: "ask", subsessions: false, tomoToolsDeny: [], fileWrite: true } as const;
const OPEN = { shell: "unsandboxed", localhost: true, apps: true, outside: "ask", tomoToolsDeny: [], fileWrite: true } as const;

/**
 * `sandboxed` is a group with no setting; `work` has its limits but insists on
 * a listed directory; `unsandboxed` and `owner` are `groupSandbox`'s
 * `unsandboxed` and `groupFullAccess`; `qa` only answers (no shell, no writes,
 * {@link QA_DENIED_TOMO_TOOLS} off).
 */
export const GROUP_POLICY_PRESETS: Readonly<Record<GroupPolicyPreset, PresetSettings>> = {
  sandboxed: BOXED,
  work: BOXED,
  unsandboxed: { ...OPEN, privateMemory: "not-loaded", subsessions: false },
  owner: { ...OPEN, privateMemory: "open", subsessions: true },
  qa: { ...BOXED, shell: "off", outside: "refuse", fileWrite: false, tomoToolsDeny: QA_DENIED_TOMO_TOOLS },
};

/** The entry's settings: its preset's, with what it sets itself on top. */
export function policySettings(entry: GroupPolicyEntry): PolicySettings {
  const base = GROUP_POLICY_PRESETS[entry.preset ?? "sandboxed"];
  const shell = entry.shell ?? base.shell;
  return {
    files: { read: [...(entry.files?.read ?? [])], write: [...(entry.files?.write ?? [])], deny: [...(entry.files?.deny ?? [])] },
    shell,
    localhost: entry.localhost ?? base.localhost,
    apps: entry.apps ?? base.apps,
    privateMemory: entry.privateMemory ?? base.privateMemory,
    outside: entry.outside ?? base.outside,
    mcpServers: shell === "unsandboxed" ? "all" : [...(entry.mcpServers ?? [])],
    subsessions: entry.subsessions ?? base.subsessions,
    tomoToolsDeny: [...new Set((entry.tomoTools?.deny ?? base.tomoToolsDeny).map(name => name === "task_status" ? "task_progress" : name))],
    fileWrite: entry.fileWrite ?? base.fileWrite,
    memory: {
      visible: entry.memory?.visible === undefined ? "all" : [...new Set(entry.memory.visible.map(memoryFolderName))],
      core: entry.memory?.core ?? true,
    },
  };
}

/** A folder of `memory.visible` as it is compared: `work/` and `work` are one. */
export function memoryFolderName(folder: string): string {
  return folder.replace(/\/+$/, "");
}

/** Folders under memory/ that no `memory.visible` may name: private memory, and every group's folder (a group always sees its own). */
const UNNAMEABLE_MEMORY = ["private", "groups"];

/** What is wrong with one folder of `memory.visible`, or null. */
function memoryFolderProblem(folder: string): PolicyProblem | null {
  const problem = (code: string, message: string): PolicyProblem => ({ code, settings: ["memory"], path: folder, message: `memory.visible: ${JSON.stringify(folder)} ${message}` });
  const name = memoryFolderName(folder);
  const parts = name.split("/");
  if (name === "" || name.startsWith("/") || name.startsWith("~") || /[\\\p{C}]/u.test(name) || parts.some((p) => p === "" || p === "." || p === ".." || p.startsWith("."))) {
    return problem("memory_folder", "is not a folder under memory/: write it relative to memory/, like \"work/\"");
  }
  if (/^memory$/i.test(parts[0]!)) return problem("memory_folder", `is written with memory/ in front: write ${JSON.stringify(parts.slice(1).join("/") + "/")}`);
  if (UNNAMEABLE_MEMORY.includes(parts[0]!.toLowerCase())) return problem("memory_closed", "is private memory or a group's folder, which no policy opens (a group always sees its own folder); remove it");
  return null;
}

export type PolicySettingName =
  | "preset" | "files.read" | "files.write" | "files.deny" | "shell" | "localhost" | "apps" | "privateMemory" | "outside" | "mcpServers" | "subsessions"
  | "tomoTools" | "fileWrite" | "memory" | "budget" | "model" | "strictDelivery";

/** An alias or id, never `provider/model`; the same pattern as models.ts (tests/group-budget.test.ts). */
export const POLICY_MODEL_RE = /^[a-z0-9][a-z0-9._:-]*(?:\[[a-z0-9_-]+\])?$/i;

/** The highest `budget.dailyUsd` taken: past it a typo (an extra zero or three) is likelier than a wish. */
export const MAX_DAILY_USD = 10_000;

export interface PolicyProblem {
  /** Stable: a UI can look up its own words by it. */
  code: string;
  /** The setting at fault, and the one it conflicts with when there is one. */
  settings: [PolicySettingName] | [PolicySettingName, PolicySettingName];
  /** The directory at fault, as written. */
  path?: string;
  /** The directory it conflicts with, as written. */
  other?: string;
  /** What conflicts and what to change, in plain English. */
  message: string;
  /** Nothing is wrong with the entry as written: the disk as it is now makes it so (a link that leads elsewhere, or nowhere). */
  fromDisk?: boolean;
}

/** Where things are on this machine. Every path absolute and, but for `real`, as `real` would return it. */
export interface PolicyPlaces {
  home: string;
  tomoHome: string;
  workspaceDir: string;
  /** No group ever reads or writes these: Tomo's private parts, keys, sign-ins. */
  closed: readonly string[];
  /** Not a group's to write: parts of the workspace, and what the CLI loads from above it. */
  readOnly: readonly string[];
  /** Run later, outside any sandbox: start-up files, launch agents, Tomo itself. */
  runsLater: readonly string[];
  /** `path` as the kernel names it, or null when that cannot be told (a dangling link, a loop). */
  real(path: string): string | null;
  /** The same places as they are spelled, nothing looked up: what is wrong by these is wrong as written. */
  asWritten?: PolicyPlaces;
}

/** Compare paths the way a case-insensitive disk does: over-matching only refuses more. */
export function foldForCompare(p: string): string {
  return p.normalize("NFKC").toLowerCase().normalize("NFKC");
}

/** Is `child` `parent` itself or inside it? */
export function pathWithin(child: string, parent: string): boolean {
  const c = foldForCompare(child);
  const p = foldForCompare(parent).replace(/\/+$/, "");
  return c === p || c.startsWith(`${p}/`);
}

const overlaps = (a: string, b: string) => pathWithin(a, b) || pathWithin(b, a);

/** The instruction files the CLI loads by itself: from the directory a session runs in, from each one above it, and
 *  from a folder below it once a file there is read. No group writes one, anywhere. */
export const CLI_INSTRUCTION_FILES: readonly string[] = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "AGENTS.local.md"];
/** Those, and what else the CLI loads from the directory a session runs in and from each one above it. No group writes them. */
export const CLI_LOADED_FILES: readonly string[] = [...CLI_INSTRUCTION_FILES, ".mcp.json"];
/** What Tomo puts into the owner's prompt from the workspace (workspace/index.ts), and what it is told to read on its own time. Nor these. */
export const PROMPT_FILES: readonly string[] = ["SOUL.md", "AGENT.md", "IDENTITY.md", "CONTINUITY.md"];
/** Nor a folder of this name, anywhere (agent/group-fs-policy.ts says why). */
export const CLAUDE_FOLDER = ".claude";
/** The CLI's durable cron jobs, in the `.claude` folder of the directory a session runs in. No group reads it. */
export const CLI_SCHEDULED_TASKS_FILE = "scheduled_tasks.json";

/** In a `.claude` folder, but not in a worktree kept in one (`.claude/worktrees/<name>`), which is a checkout like any other. */
function inClaudeFolder(path: string): boolean {
  const segments = foldForCompare(path).split("/");
  const at = segments.lastIndexOf(CLAUDE_FOLDER);
  return at !== -1 && !(segments[at + 1] === "worktrees" && segments.length > at + 2);
}

/** Relative to the home directory: folders there that hold an owner's documents, though in `~/Library`. */
const DOCUMENTS_IN_LIBRARY = ["Library/Mobile Documents", "Library/CloudStorage"];
/** Relative to the home directory: not hidden, and full of things that are run. */
const RUNS_IN_HOME = ["Library", "Applications", "bin", "go/bin"];
/** Programs and system start-up. `/private/var/folders` holds the temp directories. */
const SYSTEM_DIRS = ["/System", "/usr", "/bin", "/sbin", "/Library", "/Applications", "/opt", "/etc", "/private/etc", "/private/var"];
const TEMP_DIRS = ["/private/var/folders", "/private/var/tmp"];

/** A rule, not a list, since a list always misses one: every hidden entry of the home and all of `~/Library` but the two document-sync places. */
function runsLaterAt(real: string, places: PolicyPlaces): string | null {
  const named = places.runsLater.find((place) => overlaps(real, place));
  if (named) return named;
  const system = SYSTEM_DIRS.find((dir) => overlaps(real, dir));
  if (system && !TEMP_DIRS.some((dir) => pathWithin(real, dir))) return system;
  for (const name of RUNS_IN_HOME) {
    const place = `${places.home}/${name}`;
    if (overlaps(real, place) && !DOCUMENTS_IN_LIBRARY.some((doc) => pathWithin(real, `${places.home}/${doc}`))) return place;
  }
  if (pathWithin(real, places.home)) {
    const first = real.slice(places.home.length + 1).split("/")[0]!;
    if (first.startsWith(".")) return `${places.home}/${first}`;
  }
  return null;
}

/** `p` with `~` written out; null when it is not an absolute path a setting may hold. */
function absolutePath(p: string, home: string): string | null {
  if (p !== p.trim() || p.includes("\0")) return null;
  const expanded = p === "~" ? home : p.startsWith("~/") ? home + p.slice(1) : p;
  // `/.vol/…`, `/.nofollow/…`: instructions to the kernel, not directories.
  if (!expanded.startsWith("/") || /^\/+\.(vol|nofollow|resolve)(\/|$)/i.test(expanded)) return null;
  if (expanded.split("/").includes("..")) return null;
  return expanded.replace(/\/{2,}/g, "/").replace(/(.)\/+$/, "$1");
}

/** Places for a caller that knows none (the browser): the home directory stands for itself. */
export const PLACES_AS_TYPED: PolicyPlaces = {
  home: "/~", tomoHome: "/~/.tomo", workspaceDir: "/~/.tomo/workspace",
  closed: ["/~/.ssh", "/~/Library/Keychains", "/~/.config/gh", "/~/.netrc", "/~/.git-credentials"],
  readOnly: [], runsLater: [], real: (p) => p,
};

/** Judged by where it really leads. Also asked of each directory on every call, so a link changed after the check grants nothing. */
export function policyPathProblem(path: string, access: "read" | "write", places: PolicyPlaces): PolicyProblem | null {
  const setting: PolicySettingName = access === "write" ? "files.write" : "files.read";
  const problem = (code: string, message: string): PolicyProblem => ({ code, settings: [setting], path, message: `${setting}: ${path} ${message}` });
  const typed = absolutePath(path, places.home);
  if (typed === null) return problem("path_form", "is not an absolute (or ~/) path without `..`");
  const real = places.real(typed);
  if (real === null) return problem("path_unresolved", "cannot be resolved (a link that leads nowhere?); name a real directory");
  if (pathWithin(places.home, real)) return problem("path_home", "holds the whole home directory; list the directories the group needs instead");
  if (pathWithin(places.tomoHome, real) || (pathWithin(real, places.tomoHome) && !pathWithin(real, places.workspaceDir))) {
    return problem("path_tomo", "reaches Tomo's own files, which no group may; remove it");
  }
  const closed = places.closed.find((dir) => pathWithin(real, dir));
  if (closed) return problem("path_closed", `is closed to every group (${closed}) whatever is listed here; remove it`);
  if (access === "read") return null;
  const fixed = places.readOnly.find((dir) => pathWithin(real, dir));
  if (fixed) return problem("path_read_only", `is never a group's to write (${fixed}); remove it`);
  if (inClaudeFolder(real)) return problem("path_read_only", "is in a .claude folder, which no group writes (a skill there has its commands run outside the sandbox); remove it");
  if (pathWithin(real, places.workspaceDir)) {
    const run = places.runsLater.find((dir) => pathWithin(real, dir));
    return run ? problem("write_runs_later", `is in ${run}, where files are run later outside the sandbox; remove it`) : null;
  }
  const later = runsLaterAt(real, places);
  return later ? problem("write_runs_later", `covers ${later}, where files are run later outside the sandbox; list a directory that does not`) : null;
}

function denyProblem(path: string, settings: PolicySettings, places: PolicyPlaces): PolicyProblem | null {
  const problem = (code: string, message: string, other?: PolicySettingName): PolicyProblem =>
    ({ code, settings: other ? ["files.deny", other] : ["files.deny"], path, message: `files.deny: ${path} ${message}` });
  const typed = absolutePath(path, places.home);
  if (typed === null) return problem("path_form", "is not an absolute (or ~/) path without `..`");
  const real = places.real(typed);
  if (real === null) return problem("path_unresolved", "cannot be resolved (a link that leads nowhere?), so nothing could be denied; name the real directory");
  // A group that may write beside the link could remove it, and the deny would no longer lead to what it protects.
  if (foldForCompare(real) !== foldForCompare(typed)) return problem("deny_through_link", `goes through a link; name the real path, ${real}`);
  const memory = `${places.workspaceDir}/memory`;
  if (overlaps(real, memory)) return problem("deny_memory", "covers Tomo's memory, which reaches a group through its prompt and the memory tools, not as files; keep what is private under memory/private/ instead");
  const loaded = [CLAUDE_FOLDER, ...CLI_LOADED_FILES, ...PROMPT_FILES].map((name) => `${places.workspaceDir}/${name}`);
  if (loaded.some((file) => overlaps(real, file))) return problem("deny_loaded", "covers what Tomo loads into every conversation by itself (its prompt files, skills); take out of those files what a group should not have");
  for (const access of ["read", "write"] as const) {
    const swallowed = settings.files[access].find((dir) => {
      const at = absolutePath(dir, places.home);
      const there = at === null ? null : places.real(at);
      return there !== null && pathWithin(there, real);
    });
    if (swallowed) return { ...problem("deny_swallows", `closes all of ${swallowed}, which files.${access} opens; remove one of the two`, `files.${access}`), other: swallowed };
  }
  return null;
}

/** Tomo's own tools (`TOMO_INTERNAL_MCP_NAME`, mcp/internal-server.ts; a test holds the two equal): not a server a group is given. */
export const BUILT_IN_MCP_SERVER = "tomo-internal";
/** One server's name. Wide: a claude.ai connector is called what its maker likes (`claude.ai Notes (beta)`). What it keeps out is a pattern, and several names in one. */
const MCP_NAME_RE = /^[^\s*,\p{C}]([^*,\p{C}]*[^\s*,\p{C}])?$/u;

/** Existence is not asked: plugin and connector servers are known only to a running session, and an unknown name opens nothing. */
function mcpServerProblem(name: string): PolicyProblem | null {
  const problem = (code: string, message: string): PolicyProblem => ({ code, settings: ["mcpServers"], message: `mcpServers: ${JSON.stringify(name)} ${message}` });
  if (name === BUILT_IN_MCP_SERVER) return problem("mcp_built_in", "is Tomo's own tools, which every group has within its limits; remove it");
  if (!MCP_NAME_RE.test(name)) return problem("mcp_name", "is not a server's name. List each server by its name (there is no name for all of them)");
  return null;
}

/** Empty: usable. Shape is the caller's to check first (config-group-policies.ts). */
export function groupPolicyProblems(entry: GroupPolicyEntry, places: PolicyPlaces = PLACES_AS_TYPED): PolicyProblem[] {
  const view = new PolicyView(entry);
  const out = [...limitlessProblems(entry), ...deliveryProblems(view)];
  if (entry.preset === "owner") return [...out, ...ownerAloneProblems(entry)];
  out.push(...privateMemoryConflicts(view), ...shellConflicts(view), ...memoryConflicts(view));
  for (const name of entry.tomoTools?.deny ?? []) {
    if (name !== "task_status" && !(TOMO_TOOL_NAMES as readonly string[]).includes(name)) {
      out.push({ code: "tomo_tool_name", settings: ["tomoTools"], message: `tomoTools.deny: ${JSON.stringify(name)} is not one of Tomo's own tools; remove it or fix the name` });
    }
  }
  if (entry.preset === "work" && view.s.files.write.length === 0) {
    out.push(conflict("work_needs_directory", "preset", "files.write", `preset "work" opens no directory by itself: list the project directories in files.write`));
  }
  for (const name of entry.mcpServers ?? []) {
    const problem = mcpServerProblem(name);
    if (problem) out.push(problem);
  }
  out.push(...pathProblems(view.s, places));
  return out;
}

/** Two settings that do not go together. */
const conflict = (code: string, a: PolicySettingName, b: PolicySettingName, message: string): PolicyProblem => ({ code, settings: [a, b], message });

/** An entry with what its preset fills in. */
class PolicyView {
  readonly s: PolicySettings;
  constructor(readonly entry: GroupPolicyEntry) { this.s = policySettings(entry); }
  /** `name` as it stands, and that the preset said so when the entry does not. */
  value(name: "shell" | "localhost" | "apps" | "privateMemory"): string {
    const { entry } = this;
    return `${name} ${JSON.stringify(this.s[name])}${entry[name] === undefined ? (entry.preset ? ` (from preset "${entry.preset}")` : " (the default)") : ""}`;
  }
}

/** Spending and the model are no limit on access: an owner's equal takes them too. */
function limitlessProblems(entry: GroupPolicyEntry): PolicyProblem[] {
  const out: PolicyProblem[] = [];
  const daily = entry.budget?.dailyUsd;
  if (daily !== undefined && !(Number.isFinite(daily) && daily > 0 && daily <= MAX_DAILY_USD)) {
    out.push({ code: "budget_amount", settings: ["budget"], message: `budget.dailyUsd: ${JSON.stringify(daily)} is not an amount from more than 0 to ${MAX_DAILY_USD} US dollars` });
  }
  if (entry.model !== undefined && !POLICY_MODEL_RE.test(entry.model.trim())) {
    out.push({ code: "model_unknown", settings: ["model"], message: `model: ${JSON.stringify(entry.model)} is not a Claude model or alias (like "sonnet" or "claude-sonnet-4-6"); fix the name or remove model` });
  }
  return out;
}

/** Delivery is no limit on access either, but it leans on one tool: without it the group would hear nothing at all. */
function deliveryProblems({ entry, s }: PolicyView): PolicyProblem[] {
  if (entry.strictDelivery !== true || !s.tomoToolsDeny.includes("send_message")) return [];
  return [conflict("strict_delivery_no_send", "strictDelivery", "tomoTools",
    `strictDelivery and send_message turned off${entry.tomoTools?.deny === undefined && entry.preset ? ` (by preset "${entry.preset}")` : ""}: with strict delivery the group hears only what send_message sends, so nothing would reach it. Remove strictDelivery, or leave send_message on (tomoTools.deny without it)`)];
}

/** The owner's equal has no limits: a limit set beside preset "owner" (the first one) is a mistake. */
function ownerAloneProblems(entry: GroupPolicyEntry): PolicyProblem[] {
  const set = (["files", "shell", "localhost", "apps", "privateMemory", "outside", "mcpServers", "subsessions", "tomoTools", "fileWrite", "memory"] as const).find((name) => entry[name] !== undefined);
  if (!set) return [];
  const name: PolicySettingName = set === "files" ? "files.read" : set;
  return [{ code: "owner_alone", settings: ["preset", name],
    message: `preset "owner" and ${set}: the owner's equal has no limits to set. Remove ${set}, or choose another preset` }];
}

/** Private memory against what could read it for the group: "open" only with the owner preset; "blocked" beside a way out of the sandbox. */
function privateMemoryConflicts(view: PolicyView): PolicyProblem[] {
  const { s } = view;
  const out: PolicyProblem[] = [];
  if (s.privateMemory === "open") {
    out.push(conflict("open_needs_owner", "privateMemory", "preset", `privateMemory "open" comes only with preset "owner". Use that preset alone, or set privateMemory to "blocked" or "not-loaded"`));
  }
  if (s.privateMemory !== "blocked") return out;
  const round = (code: string, name: "shell" | "localhost" | "apps", why: string, off: string) =>
    out.push(conflict(code, "privateMemory", name, `${view.value("privateMemory")} conflicts with ${view.value(name)}: ${why}. Set ${off}, or privateMemory to "not-loaded"`));
  if (s.shell === "unsandboxed") round("blocked_unsandboxed", "shell", "that shell can read private memory", 'shell to "sandboxed"');
  if (s.apps) round("blocked_apps", "apps", "an app runs outside the sandbox and can read it for the group", "apps to false");
  if (s.localhost) round("blocked_localhost", "localhost", "a service on this machine runs outside the sandbox and can read it for the group", "localhost to false");
  return out;
}

/** What the shell, apps, localhost and fileWrite each say, against one another and the file lists. */
function shellConflicts(view: PolicyView): PolicyProblem[] {
  const { s } = view;
  const unsandboxed = s.shell === "unsandboxed";
  const out = unsandboxed ? unsandboxedConflicts(view) : s.apps ? [appsNeedUnsandboxed(view)] : [];
  if (s.shell === "off" && s.localhost) {
    out.push(conflict("localhost_needs_shell", "localhost", "shell", `${view.value("localhost")} conflicts with ${view.value("shell")}: only the shell connects to services. Set localhost to false, or shell to "sandboxed"`));
  }
  if (s.shell === "sandboxed" && s.localhost && s.files.deny.length > 0) {
    out.push(conflict("localhost_deny", "files.deny", "localhost", `files.deny conflicts with ${view.value("localhost")}: a service on this machine runs outside the sandbox and can read a denied directory for the group. Set localhost to false, or remove files.deny`));
  }
  if (!s.fileWrite && s.files.write.length > 0) {
    out.push(conflict("filewrite_write", "files.write", "fileWrite", `files.write conflicts with fileWrite false: a directory to write in, and no way to write. Remove files.write, or set fileWrite to true`));
  }
  if (!s.fileWrite && unsandboxed) {
    out.push(conflict("filewrite_unsandboxed", "fileWrite", "shell", `fileWrite false conflicts with ${view.value("shell")}: that shell writes any file. Set shell to "sandboxed" or "off", or fileWrite to true`));
  }
  return out;
}

/** An unsandboxed shell is held back by nothing: apps and localhost off, file lists and server lists, limit nothing. */
function unsandboxedConflicts(view: PolicyView): PolicyProblem[] {
  const { s } = view;
  const out: PolicyProblem[] = [];
  const held = (code: string, name: "localhost" | "apps") =>
    out.push(conflict(code, name, "shell", `${view.value(name)} conflicts with ${view.value("shell")}: nothing holds that shell back. Set shell to "sandboxed", or ${name} to true`));
  if (!s.apps) held("unsandboxed_apps_off", "apps");
  if (!s.localhost) held("unsandboxed_localhost_off", "localhost");
  for (const list of ["deny", "read", "write"] as const) {
    if (s.files[list].length === 0) continue;
    out.push(conflict(`unsandboxed_${list}`, `files.${list}`, "shell", list === "deny"
      ? `files.deny conflicts with ${view.value("shell")}: nothing keeps that shell out of a denied directory. Set shell to "sandboxed" or "off", or remove files.deny`
      : `files.${list} conflicts with ${view.value("shell")}: that group already reaches every directory, so the list limits nothing. Set shell to "sandboxed" or "off", or remove files.${list}`));
  }
  if (view.entry.mcpServers !== undefined) {
    out.push(conflict("unsandboxed_mcp", "mcpServers", "shell", `mcpServers conflicts with ${view.value("shell")}: that group already has every server, so the list limits nothing. Set shell to "sandboxed" or "off", or remove mcpServers`));
  }
  return out;
}

/** Apps on with a shell that is not unsandboxed. */
function appsNeedUnsandboxed(view: PolicyView): PolicyProblem {
  return conflict("apps_need_unsandboxed", "apps", "shell", view.s.shell === "off"
    ? `${view.value("apps")} conflicts with ${view.value("shell")}: without a shell nothing opens them. Set apps to false`
    : `${view.value("apps")} conflicts with ${view.value("shell")}: a program started by opening it runs outside the sandbox, so the shell would not be held by it. Set apps to false, or shell to "unsandboxed"`);
}

/** A memory limit, which a shell or service outside the sandbox would get round, and its folders. */
function memoryConflicts(view: PolicyView): PolicyProblem[] {
  const { s } = view;
  if (s.memory.visible === "all" && s.memory.core) return [];
  const out: PolicyProblem[] = [];
  const limited = s.memory.visible !== "all" ? "memory.visible" : "memory.core false";
  if (s.shell === "unsandboxed") out.push(conflict("memory_unsandboxed", "memory", "shell", `${limited} conflicts with ${view.value("shell")}: that shell reads all of memory. Set shell to "sandboxed" or "off", or remove memory`));
  if (s.localhost) out.push(conflict("memory_localhost", "memory", "localhost", `${limited} conflicts with ${view.value("localhost")}: a service on this machine runs outside the sandbox and can read memory for the group. Set localhost to false, or remove memory`));
  for (const folder of view.entry.memory?.visible ?? []) {
    const problem = memoryFolderProblem(folder);
    if (problem) out.push(problem);
  }
  return out;
}

/** Each listed directory, judged where it is now; one that only the disk makes a problem (`asWritten` passes it) says so. */
function pathProblems(s: PolicySettings, places: PolicyPlaces): PolicyProblem[] {
  const out: PolicyProblem[] = [];
  const { asWritten } = places;
  const check = (judge: (at: PolicyPlaces) => PolicyProblem | null): void => {
    const problem = judge(places);
    if (problem) out.push(asWritten && judge(asWritten) === null ? { ...problem, fromDisk: true } : problem);
  };
  for (const access of ["read", "write"] as const) for (const path of s.files[access]) check((at) => policyPathProblem(path, access, at));
  for (const path of s.files.deny) check((at) => denyProblem(path, s, at));
  return out;
}
