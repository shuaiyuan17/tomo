import { groupPolicyProblems, pathWithin, policySettings, QA_DENIED_TOMO_TOOLS, type GroupPolicyEntry, type PolicyProblem } from "../../../src/permissions/policy-config.js";
import { policyLevel, type PolicyLevel } from "../../../src/permissions/policy-levels.js";

/** One group's entry, in the config's shape. */
export type Row = "level" | "subsessions" | "budget" | "model" | "folders" | "servers" | "ask" | "commands" | "localhost" | "memory" | "blocked"
  | "writing" | "tools" | "shared" | "core";
/** Rows folded under "More". */
export const MORE: readonly Row[] = ["commands", "localhost", "memory", "blocked", "writing", "tools", "shared", "core"];

/** `basic`: what the group had there before. The sub-session switch goes along, but into "me", which has them. */
export function withLevel(entry: GroupPolicyEntry, level: PolicyLevel, basic: GroupPolicyEntry): GroupPolicyEntry {
  if (level === policyLevel(entry) && level !== "basic") return entry;
  // Spending is not access, nor is how replies are delivered: the budget, the model and strict delivery stay at any level.
  const spending = (next: GroupPolicyEntry) => withModel(withBudget(entry.strictDelivery === true ? { ...next, strictDelivery: true } : next, entry.budget?.dailyUsd ?? null), entry.model ?? null);
  if (level === "me") return spending({ preset: "owner" });
  const next: GroupPolicyEntry = level === "mac" ? { preset: "unsandboxed" } : { ...basic };
  return spending(withSubsessions(next, entry.subsessions === true));
}

/** Off is left out, as the closed value always is. */
export function withSubsessions(entry: GroupPolicyEntry, on: boolean): GroupPolicyEntry {
  const next: GroupPolicyEntry = { ...entry };
  delete next.subsessions;
  return on ? { ...next, subsessions: true } : next;
}

export interface Folder { path: string; access: "read" | "write" }
export function foldersOf(entry: GroupPolicyEntry): Folder[] {
  return [...(entry.files?.write ?? []).map((path) => ({ path, access: "write" as const })), ...(entry.files?.read ?? []).map((path) => ({ path, access: "read" as const }))];
}

/** An empty list is left out, so an untouched group stays untouched. */
export function withList(entry: GroupPolicyEntry, list: "read" | "write" | "deny", paths: string[]): GroupPolicyEntry {
  const files: NonNullable<GroupPolicyEntry["files"]> = { ...entry.files, [list]: paths };
  if (!paths.length) delete files[list];
  const next: GroupPolicyEntry = { ...entry, files };
  if (!Object.keys(files).length) delete next.files;
  // `work` needs a directory to write; without one it is the first level under its own name.
  if (next.preset === "work" && !next.files?.write?.length) delete next.preset;
  return next;
}
export function withFolder(entry: GroupPolicyEntry, path: string, access: "read" | "write" | null): GroupPolicyEntry {
  const keep = (list: "read" | "write") => (entry.files?.[list] ?? []).filter((p) => p !== path);
  let next = entry;
  for (const list of ["read", "write"] as const) next = withList(next, list, access === list ? [...keep(list), path] : keep(list));
  return next;
}
export function withServers(entry: GroupPolicyEntry, names: string[]): GroupPolicyEntry {
  const next: GroupPolicyEntry = { ...entry, mcpServers: names };
  if (!names.length) delete next.mcpServers;
  return next;
}

/** What its preset turns off already is left out. */
export function withTools(entry: GroupPolicyEntry, names: readonly string[]): GroupPolicyEntry {
  const next: GroupPolicyEntry = { ...entry };
  delete next.tomoTools;
  const base: readonly string[] = entry.preset === "qa" ? QA_DENIED_TOMO_TOOLS : [];
  const same = names.length === base.length && names.every((n) => base.includes(n));
  return same ? next : { ...next, tomoTools: { deny: [...names] } };
}
/** "Only what answers": what preset `qa` turns off, on any first-level entry. */
export const ANSWER_ONLY: readonly string[] = QA_DENIED_TOMO_TOOLS;

export function withFileWrite(entry: GroupPolicyEntry, on: boolean): GroupPolicyEntry {
  const next: GroupPolicyEntry = { ...entry };
  delete next.fileWrite;
  // `qa` has them off: on is said there, off is its own.
  return on === (entry.preset !== "qa") ? next : { ...next, fileWrite: on };
}

/** `visible` null: all of it. All and in are left out. */
export function withMemory(entry: GroupPolicyEntry, visible: readonly string[] | null, core: boolean): GroupPolicyEntry {
  const next: GroupPolicyEntry = { ...entry };
  delete next.memory;
  if (visible === null && core) return next;
  return { ...next, memory: { ...(visible === null ? {} : { visible: [...visible] }), ...(core ? {} : { core: false }) } };
}

export function withBudget(entry: GroupPolicyEntry, dailyUsd: number | null): GroupPolicyEntry {
  const next: GroupPolicyEntry = { ...entry };
  delete next.budget;
  return dailyUsd === null ? next : { ...next, budget: { dailyUsd } };
}
export function withModel(entry: GroupPolicyEntry, model: string | null): GroupPolicyEntry {
  const next: GroupPolicyEntry = { ...entry };
  delete next.model;
  return model === null ? next : { ...next, model };
}

/** The same policy, whatever order or defaults it is written in. */
export function samePolicy(a: GroupPolicyEntry, b: GroupPolicyEntry): boolean {
  const plain = (e: GroupPolicyEntry) => {
    const s = policySettings(e);
    return JSON.stringify([policyLevel(e), { ...s, files: { read: [...s.files.read].sort(), write: [...s.files.write].sort(), deny: [...s.files.deny].sort() }, mcpServers: s.mcpServers === "all" ? "all" : [...s.mcpServers].sort(),
      tomoToolsDeny: [...s.tomoToolsDeny].sort(), memory: { visible: s.memory.visible === "all" ? "all" : [...s.memory.visible].sort(), core: s.memory.core } },
    e.budget?.dailyUsd ?? null, e.model ?? null]);
  };
  return plain(a) === plain(b);
}

export interface Note { row: Row; item?: string; kind: NoteText; other?: string; fix?: Fix }
type NoteText =
  | "localhostMemory" | "memoryLocalhost" | "localhostCommands" | "commandsLocalhost" | "localhostBlocked" | "blockedLocalhost"
  | "folderBlocked" | "blockedFolder" | "pathForm" | "pathMissing" | "pathHome" | "pathTomo" | "pathClosed" | "pathRunsLater" | "pathReadOnly"
  | "denyLink" | "denyMemory" | "denyLoaded" | "serverName" | "serverBuiltIn" | "mix"
  | "budgetAmount" | "modelUnknown" | "toolName" | "sharedForm" | "sharedClosed" | "folderNoWrite" | "noWriteFolder" | "localhostShared" | "sharedLocalhost";
interface Fix { kind: "turnOff" | "turnOn" | "notLoaded" | "unblock" | "remove" | "readOnly" | "allMemory"; apply: (entry: GroupPolicyEntry) => GroupPolicyEntry }

const PATH_TEXT: Record<string, NoteText> = {
  path_form: "pathForm", path_unresolved: "pathMissing", path_home: "pathHome", path_tomo: "pathTomo", path_closed: "pathClosed",
  path_read_only: "pathReadOnly", write_runs_later: "pathRunsLater", deny_through_link: "denyLink", deny_memory: "denyMemory", deny_loaded: "denyLoaded",
};
const off = (e: GroupPolicyEntry): GroupPolicyEntry => { const next: GroupPolicyEntry = { ...e }; delete next.localhost; return next; };
const turnOff: Fix = { kind: "turnOff", apply: off };

/** The problems with words of their own; any other code is a path's, or a mix. */
type NotedCode = "blocked_localhost" | "localhost_needs_shell" | "localhost_deny" | "deny_swallows" | "budget_amount" | "model_unknown" | "tomo_tool_name"
  | "memory_folder" | "memory_closed" | "filewrite_write" | "memory_localhost" | "mcp_name" | "mcp_built_in";
type NotesOf = (problem: PolicyProblem, entry: GroupPolicyEntry) => Note[];

const sharedFolderNote: NotesOf = (problem) => {
  const folder = problem.path ?? "";
  return [{ row: "shared", item: folder, kind: problem.code === "memory_folder" ? "sharedForm" : "sharedClosed",
    fix: { kind: "remove", apply: (e) => withMemory(e, (e.memory?.visible ?? []).filter((f) => f !== folder), e.memory?.core ?? true) } }];
};
const serverNotes: NotesOf = (problem, entry) =>
  (entry.mcpServers ?? []).filter((name) => problem.message.includes(JSON.stringify(name))).map((name) => ({
    row: "servers", item: name, kind: problem.code === "mcp_name" ? "serverName" : "serverBuiltIn",
    fix: { kind: "remove", apply: (e) => withServers(e, (e.mcpServers ?? []).filter((n) => n !== name)) } }));

const NOTES: Record<NotedCode, NotesOf> = {
  blocked_localhost: () => [
    { row: "localhost", kind: "localhostMemory", fix: turnOff },
    { row: "memory", kind: "memoryLocalhost", fix: { kind: "notLoaded", apply: (e) => ({ ...e, privateMemory: "not-loaded" }) } }],
  localhost_needs_shell: () => [
    { row: "commands", kind: "commandsLocalhost", fix: { kind: "turnOn", apply: (e) => { const next = { ...e }; delete next.shell; return next; } } },
    { row: "localhost", kind: "localhostCommands", fix: turnOff }],
  localhost_deny: () => [
    { row: "localhost", kind: "localhostBlocked", fix: turnOff },
    { row: "blocked", kind: "blockedLocalhost", fix: { kind: "unblock", apply: (e) => withList(e, "deny", []) } }],
  deny_swallows: (problem, entry) => {
    const deny = problem.path!;
    // By the daemon's word too: it sees that two spellings are one place.
    const inside = foldersOf(entry).filter((f) => f.path === problem.other || pathWithin(f.path, deny));
    return [...inside.map((f): Note => ({ row: "folders", item: f.path, kind: "folderBlocked", other: deny, fix: { kind: "remove", apply: (e) => withFolder(e, f.path, null) } })),
      { row: "blocked", item: deny, kind: "blockedFolder", other: problem.other ?? inside[0]?.path ?? "", fix: { kind: "remove", apply: (e) => withList(e, "deny", (e.files?.deny ?? []).filter((p) => p !== deny)) } }];
  },
  budget_amount: () => [{ row: "budget", kind: "budgetAmount", fix: { kind: "remove", apply: (e) => withBudget(e, null) } }],
  model_unknown: () => [{ row: "model", kind: "modelUnknown", fix: { kind: "remove", apply: (e) => withModel(e, null) } }],
  tomo_tool_name: (problem, entry) =>
    (entry.tomoTools?.deny ?? []).filter((name) => problem.message.includes(JSON.stringify(name))).map((name) => ({
      row: "tools", item: name, kind: "toolName", fix: { kind: "remove", apply: (e) => withTools(e, policySettings(e).tomoToolsDeny.filter((n) => n !== name)) } })),
  memory_folder: sharedFolderNote,
  memory_closed: sharedFolderNote,
  filewrite_write: (_problem, entry) => [
    ...(entry.files?.write ?? []).map((path): Note => ({ row: "folders", item: path, kind: "folderNoWrite", fix: { kind: "readOnly", apply: (e) => withFolder(e, path, "read") } })),
    { row: "writing", kind: "noWriteFolder", fix: { kind: "turnOn", apply: (e) => withFileWrite(e, true) } }],
  memory_localhost: () => [
    { row: "localhost", kind: "localhostShared", fix: turnOff },
    { row: "shared", kind: "sharedLocalhost", fix: { kind: "allMemory", apply: (e) => withMemory(e, null, true) } }],
  mcp_name: serverNotes,
  mcp_built_in: serverNotes,
};
const isNoted = (code: string): code is NotedCode => Object.hasOwn(NOTES, code);

/** A listed or blocked folder at fault: removed, or made read only where only its writing is wrong. */
function pathNote(problem: PolicyProblem, path: string, kind: NoteText): Note {
  const blocked = problem.settings[0] === "files.deny";
  const writeOnly = problem.code === "path_read_only" || problem.code === "write_runs_later";
  return { row: blocked ? "blocked" : "folders", item: path, kind, fix: writeOnly ? { kind: "readOnly", apply: (e) => withFolder(e, path, "read") }
    : { kind: "remove", apply: (e) => blocked ? withList(e, "deny", (e.files?.deny ?? []).filter((p) => p !== path)) : withFolder(e, path, null) } };
}

/** At both settings, each with its own way out. */
export function notesFor(problem: PolicyProblem, entry: GroupPolicyEntry): Note[] {
  if (isNoted(problem.code)) return NOTES[problem.code](problem, entry);
  const text = PATH_TEXT[problem.code];
  if (text && problem.path !== undefined) return [pathNote(problem, problem.path, text)];
  // A mix only a hand-written file can hold: the levels have no such thing, so picking one settles it.
  return [{ row: "level", kind: "mix" }];
}

/** By picking the first level; what was closed stays closed. */
export function untangled(entry: GroupPolicyEntry): GroupPolicyEntry {
  return { ...(entry.files ? { files: entry.files } : {}), ...(entry.mcpServers ? { mcpServers: entry.mcpServers } : {}),
    ...(entry.shell === "off" ? { shell: "off" as const } : {}), ...(entry.outside === "refuse" ? { outside: "refuse" as const } : {}),
    ...(entry.tomoTools ? { tomoTools: entry.tomoTools } : {}), ...(entry.fileWrite === false ? { fileWrite: false } : {}), ...(entry.memory ? { memory: entry.memory } : {}),
    ...(entry.budget ? { budget: entry.budget } : {}), ...(entry.model !== undefined ? { model: entry.model } : {}) };
}

/** Settings in conflict are only the same as themselves: mending them is a change. */
export function nothingToSave(a: GroupPolicyEntry, b: GroupPolicyEntry): boolean {
  return JSON.stringify(a) === JSON.stringify(b) || (samePolicy(a, b) && ![a, b].some((e) => groupPolicyProblems(e).some((p) => p.settings.length === 2)));
}
