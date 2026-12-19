import { groupPolicyProblems, pathWithin, policySettings, type GroupPolicyEntry, type PolicyProblem } from "../../../src/permissions/policy-config.js";
import { policyLevel, type PolicyLevel } from "../../../src/permissions/policy-levels.js";

/**
 * What the editor works on: one group's entry. The page offers three levels
 * and, on the first one, single settings; the entry keeps the config's shape.
 */
export type Row = "level" | "subsessions" | "folders" | "servers" | "ask" | "commands" | "localhost" | "memory" | "blocked";
/** Rows folded under "More". */
export const MORE: readonly Row[] = ["commands", "localhost", "memory", "blocked"];

/** The entry for a level; `basic` is what the group had there before, when it had something. The sub-session switch goes along, but into "me", which has them. */
export function withLevel(entry: GroupPolicyEntry, level: PolicyLevel, basic: GroupPolicyEntry): GroupPolicyEntry {
  if (level === policyLevel(entry) && level !== "basic") return entry;
  if (level === "me") return { preset: "owner" };
  const next: GroupPolicyEntry = level === "mac" ? { preset: "unsandboxed" } : { ...basic };
  return withSubsessions(next, entry.subsessions === true);
}

/** `entry` with the sub-session tools on or off; off is left out, as the closed value always is. */
export function withSubsessions(entry: GroupPolicyEntry, on: boolean): GroupPolicyEntry {
  const next: GroupPolicyEntry = { ...entry };
  delete next.subsessions;
  return on ? { ...next, subsessions: true } : next;
}

export interface Folder { path: string; access: "read" | "write" }
export function foldersOf(entry: GroupPolicyEntry): Folder[] {
  return [...(entry.files?.write ?? []).map((path) => ({ path, access: "write" as const })), ...(entry.files?.read ?? []).map((path) => ({ path, access: "read" as const }))];
}

/** `entry` with one list of directories replaced; an empty list is left out, so an untouched group stays untouched. */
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

/** The same policy, whatever order or defaults it is written in. */
export function samePolicy(a: GroupPolicyEntry, b: GroupPolicyEntry): boolean {
  const plain = (e: GroupPolicyEntry) => { const s = policySettings(e); return JSON.stringify([policyLevel(e), { ...s, files: { read: [...s.files.read].sort(), write: [...s.files.write].sort(), deny: [...s.files.deny].sort() }, mcpServers: s.mcpServers === "all" ? "all" : [...s.mcpServers].sort() }]); };
  return plain(a) === plain(b);
}

/** One problem at one row (and at one directory or server in it). */
export interface Note { row: Row; item?: string; kind: NoteText; other?: string; fix?: Fix }
export type NoteText =
  | "localhostMemory" | "memoryLocalhost" | "localhostCommands" | "commandsLocalhost" | "localhostBlocked" | "blockedLocalhost"
  | "folderBlocked" | "blockedFolder" | "pathForm" | "pathMissing" | "pathHome" | "pathTomo" | "pathClosed" | "pathRunsLater" | "pathReadOnly"
  | "denyLink" | "denyMemory" | "denyLoaded" | "serverName" | "serverBuiltIn" | "mix";
export interface Fix { kind: "turnOff" | "turnOn" | "notLoaded" | "unblock" | "remove" | "readOnly"; apply: (entry: GroupPolicyEntry) => GroupPolicyEntry }

const PATH_TEXT: Record<string, NoteText> = {
  path_form: "pathForm", path_unresolved: "pathMissing", path_home: "pathHome", path_tomo: "pathTomo", path_closed: "pathClosed",
  path_read_only: "pathReadOnly", write_runs_later: "pathRunsLater", deny_through_link: "denyLink", deny_memory: "denyMemory", deny_loaded: "denyLoaded",
};
const off = (e: GroupPolicyEntry): GroupPolicyEntry => { const next: GroupPolicyEntry = { ...e }; delete next.localhost; return next; };

/** A problem of the shared check, as the rows show it: at both settings, each with its own way out. */
export function notesFor(problem: PolicyProblem, entry: GroupPolicyEntry): Note[] {
  const turnOff: Fix = { kind: "turnOff", apply: off };
  switch (problem.code) {
    case "blocked_localhost": return [
      { row: "localhost", kind: "localhostMemory", fix: turnOff },
      { row: "memory", kind: "memoryLocalhost", fix: { kind: "notLoaded", apply: (e) => ({ ...e, privateMemory: "not-loaded" }) } }];
    case "localhost_needs_shell": return [
      { row: "commands", kind: "commandsLocalhost", fix: { kind: "turnOn", apply: (e) => { const next = { ...e }; delete next.shell; return next; } } },
      { row: "localhost", kind: "localhostCommands", fix: turnOff }];
    case "localhost_deny": return [
      { row: "localhost", kind: "localhostBlocked", fix: turnOff },
      { row: "blocked", kind: "blockedLocalhost", fix: { kind: "unblock", apply: (e) => withList(e, "deny", []) } }];
    case "deny_swallows": {
      const deny = problem.path!;
      // By the daemon's word too: it sees that two spellings are one place.
      const inside = foldersOf(entry).filter((f) => f.path === problem.other || pathWithin(f.path, deny));
      return [...inside.map((f): Note => ({ row: "folders", item: f.path, kind: "folderBlocked", other: deny, fix: { kind: "remove", apply: (e) => withFolder(e, f.path, null) } })),
        { row: "blocked", item: deny, kind: "blockedFolder", other: problem.other ?? inside[0]?.path ?? "", fix: { kind: "remove", apply: (e) => withList(e, "deny", (e.files?.deny ?? []).filter((p) => p !== deny)) } }];
    }
    case "mcp_name": case "mcp_built_in":
      return (entry.mcpServers ?? []).filter((name) => problem.message.includes(JSON.stringify(name))).map((name) => ({
        row: "servers", item: name, kind: problem.code === "mcp_name" ? "serverName" : "serverBuiltIn",
        fix: { kind: "remove", apply: (e) => withServers(e, (e.mcpServers ?? []).filter((n) => n !== name)) } }));
  }
  const text = PATH_TEXT[problem.code];
  if (text && problem.path !== undefined) {
    const path = problem.path;
    const blocked = problem.settings[0] === "files.deny";
    const writeOnly = problem.code === "path_read_only" || problem.code === "write_runs_later";
    return [{ row: blocked ? "blocked" : "folders", item: path, kind: text, fix: writeOnly ? { kind: "readOnly", apply: (e) => withFolder(e, path, "read") }
      : { kind: "remove", apply: (e) => blocked ? withList(e, "deny", (e.files?.deny ?? []).filter((p) => p !== path)) : withFolder(e, path, null) } }];
  }
  // A mix only a hand-written file can hold: the levels have no such thing, so picking one settles it.
  return [{ row: "level", kind: "mix" }];
}

/** Out of settings that do not fit together, by picking the first level: its folders and servers, and what was closed stays closed. */
export function untangled(entry: GroupPolicyEntry): GroupPolicyEntry {
  return { ...(entry.files ? { files: entry.files } : {}), ...(entry.mcpServers ? { mcpServers: entry.mcpServers } : {}),
    ...(entry.shell === "off" ? { shell: "off" as const } : {}), ...(entry.outside === "refuse" ? { outside: "refuse" as const } : {}) };
}

/** Does `a` come to the same as `b`, so that there is nothing to save? Settings in conflict are only the same as themselves: mending them is a change. */
export function nothingToSave(a: GroupPolicyEntry, b: GroupPolicyEntry): boolean {
  return JSON.stringify(a) === JSON.stringify(b) || (samePolicy(a, b) && ![a, b].some((e) => groupPolicyProblems(e).some((p) => p.settings.length === 2)));
}
