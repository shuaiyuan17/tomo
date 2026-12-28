// The gate table (docs/permissions-and-privacy.md, "The path judged is the
// path opened"): every place a path from the model, a tool argument, a
// message, a request or the config is judged and then opened, sent, served or
// written; who judges, what opens, and whether both act on one resolved value.
// tests/path-gate-property.test.ts puts one property to each checked row; the
// meta test there scans src/ for the judging functions' callers and fails for
// a module no row claims.

/**
 * `checked`: a test drives the gate's real entry point with the shared
 * generator's spellings and asserts the property at what was opened.
 * `pinned: <finding>: <today>`: today's behaviour breaks the property; a test
 * asserts it, and a fix fails that test (then the cell flips).
 * `covered: <how>`: no spelling reaches it from outside, or a test of its own
 * holds it in the safe shape (named).
 * `never called: <why>`: the gate is wired, but nothing calls it on any path
 * (a probe of the real CLI shows it); its own tests (named) hold the function.
 */
type Cell = "checked" | `pinned: ${string}: ${string}` | `covered: ${string}` | `never called: ${string}`;

export type GateId =
  | "group-file-tools" | "summoned-file-tools" | "summoned-subagent-file-tools" | "unsandboxed-file-tools" | "group-search"
  | "reply-attachments" | "reply-attachments-unsandboxed" | "direct-attachments" | "direct-attachments-unsandboxed"
  | "permission-answer" | "group-shell" | "memory-store-guard" | "todo-db-guards" | "task-memory-guard"
  | "agent-profile-writes" | "skills-writes"
  | "memory-tools" | "web-session-media" | "web-outgoing-media" | "shelf" | "home-assets" | "memory-reader"
  | "content-file" | "opencode" | "acp-cwd" | "inbound-files" | "config-extras";

export interface GateRow {
  id: GateId;
  what: string;
  /** The function that judges. */
  judge: string;
  /** What opens, sends, serves or writes what was let through. */
  opens: string;
  /**
   * `one value`: resolved once, and the judged value is what is opened.
   * `descriptor`: opened without following a link, then the open file checked.
   * `both readings`: the opener re-reads the spelling, and the judge judges
   * every reading (as spelled and in the kernel's order) or refuses a spelling
   * whose readings differ (`isAmbiguousPath`).
   * `kernel`: the kernel judges at the open (the sandbox profile).
   * `one reading`: the judge takes one reading and the opener may take another.
   */
  shape: "one value" | "descriptor" | "both readings" | "kernel" | "one reading";
  /** The modules under src/ the row claims: each calls a judging function (the meta scan). */
  modules: string[];
  /** An owner-made hard link to a closed file: refused, or out of scope with the reason. */
  hardLinks: "refused" | `out of scope: ${string}`;
  cell: Cell;
}

const OWNER_HARD_LINK = "out of scope: only the owner (or a process outside the sandbox) can make one; a group's shell cannot make a link";
const NO_HARD_LINK = "out of scope: nothing a group names";

export const GATES: GateRow[] = [
  {
    id: "group-file-tools",
    what: "Read, Write and Edit on a sandboxed group's own turn",
    judge: "privateMemoryGate: callReachesPrivateMemory, callReachesOtherGroupMemory, callReachesHarnessData, callIsHomeWrite, callNamesAmbiguousPath, callGroupPathDenial; memoryStoreGate before it",
    opens: "the CLI's file tool, from the workspace",
    shape: "both readings",
    modules: ["src/agent/private-memory-guard.ts", "src/agent/private-memory-access.ts", "src/agent/private-memory-reach.ts", "src/agent/group-fs-policy.ts", "src/agent/permission-paths.ts", "src/agent/memory-store-guard.ts", "src/agent/owner-instructions.ts"],
    hardLinks: OWNER_HARD_LINK,
    cell: "checked",
  },
  {
    id: "summoned-file-tools",
    what: "Read, Write and Edit on a group's turn summoned into the owner's session",
    judge: "privateMemoryGate with the summoned-turn bar and the summoning group's policy",
    opens: "the CLI's file tool, from the workspace",
    shape: "both readings",
    modules: [],
    hardLinks: OWNER_HARD_LINK,
    cell: "checked",
  },
  {
    id: "summoned-subagent-file-tools",
    what: "Read and Write from a background subagent a summoned group's turn started, after that turn ended",
    judge: "privateMemoryGate, the bar and the caller from TurnScope.turnsFor (the turn that started the agent: subagent-audiences.ts)",
    opens: "the CLI's file tool, from the workspace",
    shape: "both readings",
    modules: ["src/agent/turn-scope.ts", "src/agent/subagent-audiences.ts", "src/agent/sdk-options.ts"],
    hardLinks: OWNER_HARD_LINK,
    cell: "checked",
  },
  {
    id: "unsandboxed-file-tools",
    what: "Read, Write and Edit on an `unsandboxed` group's turn: the private-memory guards only",
    judge: "privateMemoryGate (files.everywhere: the checks before the path policy), memoryStoreGate",
    opens: "the CLI's file tool, from the workspace",
    shape: "both readings",
    modules: [],
    hardLinks: "out of scope: full trust; its shell reads the file under any name",
    cell: "checked",
  },
  {
    id: "group-search",
    what: "Glob and Grep on a sandboxed group's own turn: the root they walk",
    judge: "privateMemoryGate: callIsBarredSearch (a barred folder at, in or above the root), callGroupPathDenial on effectiveSearchRoot",
    opens: "the CLI's search, walking the root without following the links it meets",
    shape: "both readings",
    modules: [],
    hardLinks: OWNER_HARD_LINK,
    cell: "checked",
  },
  {
    id: "reply-attachments",
    what: "A `MEDIA:` tag in a sandboxed group's reply block",
    judge: "findAttachmentTags (the expanded value), attachmentBarredFor, once per path per block",
    opens: "the channel, with the path it is handed, from the daemon's cwd",
    shape: "both readings",
    modules: ["src/agent/delivery-pipeline.ts", "src/agent/text-utils.ts", "src/agent/session-access.ts"],
    hardLinks: OWNER_HARD_LINK,
    cell: "checked",
  },
  {
    id: "reply-attachments-unsandboxed",
    what: "A `MEDIA:` tag in an `unsandboxed` group's reply block",
    judge: "findAttachmentTags, attachmentBarredFor (files.everywhere: hasSeveralNames, credentialAttachmentPath)",
    opens: "the channel, with the path it is handed, from the daemon's cwd",
    shape: "both readings",
    modules: [],
    hardLinks: "refused",
    cell: "checked",
  },
  {
    id: "direct-attachments",
    what: "A `MEDIA:` tag in a sandboxed group's `send_message` direct",
    judge: "findAttachmentTags, isAttachmentBarred (attachmentBarredFor)",
    opens: "the channel, with the path it is handed, from the daemon's cwd",
    shape: "both readings",
    modules: ["src/agent/proactive-send.ts"],
    hardLinks: OWNER_HARD_LINK,
    cell: "checked",
  },
  {
    id: "direct-attachments-unsandboxed",
    what: "A `MEDIA:` tag in an `unsandboxed` group's `send_message` direct",
    judge: "findAttachmentTags, isAttachmentBarred (attachmentBarredFor)",
    opens: "the channel, with the path it is handed, from the daemon's cwd",
    shape: "both readings",
    modules: [],
    hardLinks: "refused",
    cell: "checked",
  },
  {
    id: "permission-answer",
    what: "`request_permission`'s \"already allowed\": a promise that the next file-tool call succeeds",
    judge: "resolveRequestedPath (broker.ts: one real path), then assessGroupPermission",
    opens: "the CLI's file tool on the next call, from the workspace",
    shape: "one value",
    modules: ["src/permissions/broker.ts"],
    hardLinks: OWNER_HARD_LINK,
    cell: "checked",
  },
  {
    id: "group-shell",
    what: "A sandboxed group's Bash: the sandbox-exec profile",
    judge: "groupPathPolicy and the profile builder (bash-sandbox.ts: kernelRealPath, resolvedDenies)",
    opens: "the kernel, under the profile, at each open(2) (run for real on macOS)",
    shape: "kernel",
    modules: ["src/agent/bash-sandbox.ts"],
    hardLinks: OWNER_HARD_LINK,
    cell: "checked",
  },
  {
    id: "memory-store-guard",
    what: "Direct file-tool writes to memory Markdown, refused on every session (`memory.storeGuard: enforce`)",
    judge: "memoryStoreGate",
    opens: "the CLI's file tool, from the workspace",
    shape: "both readings",
    modules: [],
    hardLinks: NO_HARD_LINK,
    cell: "checked",
  },
  {
    id: "todo-db-guards",
    what: "Direct file-tool writes to the todo store and to tomo.db, refused on every session",
    judge: "writesTodoStore, writesDb (landsInPrivate over the store)",
    opens: "the CLI's file tool, from the workspace",
    shape: "both readings",
    modules: ["src/agent/todo-store-guard.ts", "src/agent/db-guard.ts"],
    hardLinks: NO_HARD_LINK,
    cell: "checked",
  },
  {
    id: "task-memory-guard",
    what: "A sub-session's file-tool writes to memory/ and the prompt files",
    judge: "subsessionMemoryGate (writesMemory)",
    opens: "the CLI's file tool, from the workspace",
    shape: "both readings",
    modules: ["src/agent/subsessions/memory-guard.ts"],
    hardLinks: NO_HARD_LINK,
    cell: "checked",
  },
  {
    id: "agent-profile-writes",
    what: "An `agentProfiles` subagent's Write and Edit, allowed only inside its write roots",
    judge: "agentProfileGate: landsInWriteRoot (insideOnEveryReading)",
    opens: "the CLI's file tool, which tidies `..` before links",
    shape: "both readings",
    modules: ["src/agent/agent-profile-guard.ts", "src/agent/bash-write-targets.ts"],
    hardLinks: NO_HARD_LINK,
    cell: "checked",
  },
  {
    id: "skills-writes",
    what: "The owner's session writing under `.claude/skills/` without a permission prompt",
    judge: "canUseTool: landsInSkills (insideOnEveryReading)",
    opens: "the CLI's file tool, which tidies `..` before links",
    shape: "both readings",
    modules: ["src/agent/skills-guard.ts"],
    hardLinks: NO_HARD_LINK,
    cell: "never called: every session given this canUseTool runs under bypassPermissions, and the CLI then never calls it (tests/cli-probe-paths.test.ts); tests/skills-guard-readings.test.ts, tests/permissions.test.ts",
  },
  {
    id: "memory-tools",
    what: "The memory tools' `path` argument",
    judge: "MemoryStore: memoryPathParts (relative, no `.`, `..`, `~`), refuseForAudience, refuseLinksAlong, placeOk",
    opens: "readMemoryFile (O_NOFOLLOW, then checked) and writeFileAtomicSync with placeOk again before the rename",
    shape: "descriptor",
    modules: ["src/memory/store.ts", "src/workspace/memory-index.ts", "src/mcp/memory-tools.ts", "src/people.ts"],
    hardLinks: "refused",
    cell: "covered: no spelling but a plain relative name reaches it (memoryPathParts); tests/memory-tools.test.ts, tests/memory-outside-reads.test.ts, tests/memory-group-folder.test.ts",
  },
  {
    id: "content-file",
    what: "`memory_write`'s `content_file`, on the owner's turn",
    judge: "readContentFile: realpathSync.native once, refusePlace on it",
    opens: "openSync(real, O_NOFOLLOW), then realpath, inode and link count checked again",
    shape: "descriptor",
    modules: ["src/memory/content-file.ts"],
    hardLinks: "refused",
    cell: "covered: one resolved value, opened by descriptor and re-checked; tests/memory-content-file.test.ts",
  },
  {
    id: "web-session-media",
    what: "`/api/v1/sessions/:id/{media,file,pdf,video}?path=`: a file a served history page named",
    judge: "WebData.readImage / openAttachment: the path must be one the history named; realpath, inside the workspace, outside memory/private/",
    opens: "open(real, O_NOFOLLOW), link count checked (openAttachment re-checks the inode)",
    shape: "one value",
    modules: ["src/web/data.ts", "src/web/api/files.ts"],
    hardLinks: "refused",
    cell: "covered: only a path a history page named, resolved once; tests/web-media.test.ts",
  },
  {
    id: "web-outgoing-media",
    what: "The web view's copy of a sent file (web delivery, `mirrorMedia`, a task's report attachments)",
    judge: "OutgoingMediaStore.file: isPrivate on the spelling and on realpathSync.native of it",
    opens: "openSync(real, O_NOFOLLOW)",
    shape: "one value",
    modules: ["src/web/outgoing-media.ts", "src/agent/subsessions/attachments.ts", "src/channels/web.ts"],
    hardLinks: OWNER_HARD_LINK,
    cell: "covered: judged and opened on one real path; tests/web-outgoing-media.test.ts, tests/subsessions-attachments.test.ts",
  },
  {
    id: "shelf",
    what: "The Shelf: `shelf://` links in replies, `/api/v1/shelf/*?name=`, trash and restore",
    judge: "parseShelfPath, folderPath, ordinaryFile",
    opens: "openNoFollow (O_NOFOLLOW, realpath equal, inode equal); trash renames by path after a re-check, the landing verified",
    shape: "descriptor",
    modules: ["src/shelf/files.ts", "src/shelf/trash.ts", "src/shelf/pins.ts", "src/shelf/ask.ts", "src/channels/shelf-links.ts", "src/web/api/shelf.ts"],
    hardLinks: "refused",
    cell: "covered: names, not paths, then a descriptor; tests/shelf.test.ts, tests/shelf-trash.test.ts, tests/shelf-link-attachments.test.ts",
  },
  {
    id: "home-assets",
    what: "Home assets and drafts: `/api/v1/home/assets/:name`, `home_check`'s `file`",
    judge: "ASSET_NAME / DRAFT_NAME (a name, no folder), homeDirectory",
    opens: "openNoFollow",
    shape: "descriptor",
    modules: ["src/home/files.ts"],
    hardLinks: NO_HARD_LINK,
    cell: "covered: a name, not a path, then a descriptor; tests/home-web.test.ts, tests/home-check.test.ts",
  },
  {
    id: "memory-reader",
    what: "The web Study's `/api/v1/memory/file?path=`",
    judge: "MemoryReader.read: parts, landsInPrivate, the folders on the way by inode",
    opens: "open(O_NOFOLLOW), link count, the folders and landsInPrivate again",
    shape: "descriptor",
    modules: ["src/workspace/memory-reader.ts"],
    hardLinks: "refused",
    cell: "covered: a descriptor, judged again after the open; tests/web-memory-reader.test.ts",
  },
  {
    id: "opencode",
    what: "An OpenCode session's file tools",
    judge: "toolCallsOf (runtime/opencode/tool-call.ts) into the same gates; plugin.ts refuses a leading `~`, readAsOnDisk",
    opens: "OpenCode's own tools, from the workspace",
    shape: "both readings",
    modules: ["src/runtime/opencode/plugin.ts", "src/runtime/opencode/read-target.ts"],
    hardLinks: OWNER_HARD_LINK,
    cell: "covered: the same gate as group-file-tools after translation; tests/opencode-gate-corpus.test.ts and the OpenCode contract job",
  },
  {
    id: "acp-cwd",
    what: "An agent CLI task's working folder",
    judge: "acpPlace: realpathSync once, inside a configured root",
    opens: "the task, started in the resolved folder",
    shape: "one value",
    modules: ["src/agent/acp/wiring.ts", "src/agent/acp/antigravity.ts"],
    hardLinks: NO_HARD_LINK,
    cell: "covered: the resolved folder is what is used; tests/acp-backend.test.ts, tests/acp-spawn.test.ts",
  },
  {
    id: "inbound-files",
    what: "A file an incoming iMessage names in chat.db",
    judge: "storeLocalFile: realpath, lstat, size",
    opens: "a copy of the resolved path",
    shape: "one value",
    modules: ["src/channels/inbound-storage.ts"],
    hardLinks: NO_HARD_LINK,
    cell: "covered: the path is the Messages database's, not a person's; tests/inbound-storage.test.ts",
  },
  {
    id: "config-extras",
    what: "A group's directories in `groupPolicies` / `groupSandbox` and its grants",
    judge: "policyPathProblem / keptExtras, at load and again on every call",
    opens: "the profile and the file gate, which resolve them again (group-shell, group-file-tools)",
    shape: "both readings",
    modules: ["src/permissions/policy-config.ts", "src/permissions/policy-places.ts", "src/permissions/policy-edit.ts"],
    hardLinks: NO_HARD_LINK,
    cell: "covered: the owner's own config; re-judged on every use; tests/group-policies-sandbox.test.ts",
  },
];
