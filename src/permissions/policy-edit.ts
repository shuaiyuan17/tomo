/**
 * `groupPolicies` as the owner's web page reads and writes it, in the daemon.
 * Each group has a `rev` over everything that decides its access, compared
 * under the config lock: a save from a stale page is refused, never merged.
 * The check is the start's, against the disk (`placesFor`, deep). Nothing here
 * touches the live config: the caller has the reload read the written file.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expandTilde } from "../agent/bash-write-targets.js";
import { isValidExtraPath, reachesTomoHome } from "../agent/group-fs-policy.js";
import { withConfigLockSync } from "../config-file.js";
import { groupPolicyEntrySchema, olderSettingsNaming } from "../config-group-policies.js";
import { groupShellAllowlistSchema, groupSandboxSchema } from "../config-group-sandbox.js";
import { backupFileIfExistsSync, isEnoent, rewriteTargetSync, writeJsonAtomicSync } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { MAX_CONFIG_BYTES } from "../mcp/config-edit.js";
import { groupPolicyProblems, pathWithin, policyPathProblem, type GroupPolicyEntry, type GroupPolicyPreset, type PolicyPlaces, type PolicyProblem } from "./policy-config.js";
import { canonicalPolicy, policyOpenings, type PolicyOpening } from "./policy-levels.js";
import { configuredPrograms, placesFor, signInPaths, type PlacesConfig } from "./policy-places.js";

/** What moving a group from the older settings changes for it. */
export type PolicyMoveChange =
  /** A sign-in in a directory it has is closed. */
  | { kind: "signIn"; path: string }
  /** A directory (or a place in one) it could write, it can only read. */
  | { kind: "readOnly"; path: string }
  /** A directory no group may have is left out. */
  | { kind: "dropped"; path: string }
  /** Pages served by this machine can no longer be fetched; `shared`: only by its tasks and on turns shared with another chat. */
  | { kind: "localPages" | "localPagesShared" }
  /** It and another group can no longer start turns in each other's chat. */
  | { kind: "handover" }
  /** Beside its full access it had older settings, which counted on turns shared with another chat. */
  | { kind: "sharedTurns" }
  /** Its folder list goes, with the Always allow records in it: it reaches every folder, until it is narrowed. */
  | { kind: "folderList" };

interface PolicyMove {
  entry: GroupPolicyEntry;
  changes: PolicyMoveChange[];
  /** Names this very proposal: it depends on the disk too, which `rev` does not cover. */
  id: string;
}

export interface GroupPolicyState {
  source: "none" | "policy" | "older";
  /** Set when the entry cannot be read as one at all: what it was meant to limit cannot be shown, so nothing here may replace it. */
  unreadable?: true;
  /** Without its grant records. For an older group: what its older settings give. */
  entry: GroupPolicyEntry;
  /** What keeps the entry from being used (the older settings have no such check). */
  problems: PolicyProblem[];
  move?: PolicyMove;
  rev: string;
}

type File = Record<string, unknown>;
type OldEntry = { extraRead?: unknown; extraWrite?: unknown; unsandboxed?: unknown; grants?: unknown };
export type PolicyEditConfig = PlacesConfig;

/** config.json as it is, or null: unreadable is not empty. */
export function readConfigFile(path: string): File | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch (err) {
    return isEnoent(err) && !existsSync(path) ? {} : null;
  }
}

/** The places a save is judged by: this machine now, with what both the run and the file name as programs. */
export function placesForFile(config: PolicyEditConfig, file: File): PolicyPlaces {
  const programPaths = [...new Set([...(config.programPaths ?? []), ...configuredPrograms(file, process.env, undefined, config.workspaceDir)])];
  return placesFor({ ...config, programPaths }, { deep: true, file });
}

const policiesOf = (file: File): Record<string, unknown> => (isRecord(file.groupPolicies) ? file.groupPolicies : {});
const oldEntryOf = (file: File, key: string): OldEntry | undefined => {
  const groups = isRecord(file.groupSandbox) ? file.groupSandbox.groups : undefined;
  const entry = isRecord(groups) && Object.hasOwn(groups, key) ? groups[key] : undefined;
  return isRecord(entry) ? entry : undefined;
};
const strings = (value: unknown): string[] => (Array.isArray(value) ? [...new Set(value.filter((v): v is string => typeof v === "string"))] : []);

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

function revOf(file: File, key: string): string {
  const policies = policiesOf(file);
  return digest([Object.hasOwn(policies, key) ? policies[key] : null, olderSettingsNaming(key, file), oldEntryOf(file, key) ?? null]);
}

/** The groups config.json names, wherever. */
export function groupsNamed(file: File): string[] {
  const sandbox = isRecord(file.groupSandbox) && isRecord(file.groupSandbox.groups) ? Object.keys(file.groupSandbox.groups) : [];
  return [...new Set([...Object.keys(policiesOf(file)), ...sandbox, ...strings(file.groupShellAllowlist), ...strings(file.groupFullAccess)])];
}

/** Why the older settings cannot be read (nothing of them is in force then): what they were to give cannot be told, so nothing is moved out of them. */
function oddOlder(file: File): PolicyProblem[] {
  const sandbox = groupSandboxSchema.safeParse(file.groupSandbox ?? {});
  if (!sandbox.success) return shapeProblems(sandbox.error);
  const lists = [file.groupShellAllowlist, file.groupFullAccess].map((list) => groupShellAllowlistSchema.safeParse(list ?? []));
  return lists.flatMap((list) => (list.success ? [] : shapeProblems(list.error)));
}

/** What the older settings give `key`, in the shape of a policy (permissions/group-policy.ts says how they are read). */
function olderAsPolicy(file: File, key: string): GroupPolicyEntry {
  if (strings(file.groupFullAccess).includes(key)) return { preset: "owner" };
  const old = oldEntryOf(file, key);
  if (old ? old.unsandboxed === true : strings(file.groupShellAllowlist).includes(key)) return { preset: "unsandboxed" };
  const write = strings(old?.extraWrite);
  const read = strings(old?.extraRead).filter((p) => !write.includes(p));
  const files = { ...(read.length ? { read } : {}), ...(write.length ? { write } : {}) };
  return Object.keys(files).length ? { files } : {};
}

/** A move of `key` to `groupPolicies`: the closest entry that can be used, and what is different about it. */
function moveOf(file: File, key: string, config: PolicyEditConfig, places: PolicyPlaces, otherGroups: boolean): PolicyMove {
  const handover: PolicyMoveChange[] = otherGroups ? [{ kind: "handover" }] : [];
  const now = olderAsPolicy(file, key);
  const old = oldEntryOf(file, key);
  if (now.preset) return proposal(now, [...presetMoveChanges(now.preset, old, file, key), { kind: "localPagesShared" }, ...handover]);
  const kept = foldersKept(now.files?.write ?? [], now.files?.read ?? [], config, places);
  const home = homedir();
  const changes: PolicyMoveChange[] = [...kept.changes,
    ...signInsWithin([...kept.read, ...kept.write], places, home).map((path): PolicyMoveChange => ({ kind: "signIn", path: tildeShort(path, home) })),
    ...workspacePrograms(places).map((path): PolicyMoveChange => ({ kind: "readOnly", path: tildeShort(path, home) })),
    { kind: "localPages" }, ...handover];
  const { read, write } = kept;
  const files = { ...(read.length ? { read } : {}), ...(write.length ? { write } : {}) };
  return proposal(Object.keys(files).length ? { files } : {}, changes);
}

function proposal(entry: GroupPolicyEntry, changes: PolicyMoveChange[]): PolicyMove {
  return { entry, changes, id: digest([entry, changes]) };
}

/** What a group the older settings trust wholly loses besides: its folder list, or what counted on turns shared with another chat. */
function presetMoveChanges(preset: GroupPolicyPreset, old: OldEntry | undefined, file: File, key: string): PolicyMoveChange[] {
  const listed = strings(old?.extraRead).length > 0 || strings(old?.extraWrite).length > 0;
  const trusted = old ? old.unsandboxed === true : strings(file.groupShellAllowlist).includes(key);
  if (preset === "owner") return trusted || listed ? [{ kind: "sharedTurns" }] : [];
  return listed ? [{ kind: "folderList" }] : [];
}

/** The older folders a policy keeps, and what becomes of each one it cannot keep as it was. */
interface FoldersKept {
  read: string[];
  write: string[];
  changes: PolicyMoveChange[];
}

/** Written folders first, then read ones. */
function foldersKept(written: readonly string[], readable: readonly string[], config: PolicyEditConfig, places: PolicyPlaces): FoldersKept {
  const changes: PolicyMoveChange[] = [];
  const read: string[] = [];
  const write: string[] = [];
  /** What the older settings take but have never given: nothing is lost with it. */
  const gaveNothing = (p: string) => !isValidExtraPath(p) || reachesTomoHome(expandTilde(p), config.tomoHome, config.workspaceDir);
  for (const path of written) {
    if (gaveNothing(path)) continue;
    if (policyPathProblem(path, "write", places) === null) write.push(path);
    else if (policyPathProblem(path, "read", places) === null) { read.push(path); changes.push({ kind: "readOnly", path }); }
    else changes.push({ kind: "dropped", path });
  }
  for (const path of readable) {
    if (gaveNothing(path)) continue;
    if (policyPathProblem(path, "read", places) === null) read.push(path);
    else changes.push({ kind: "dropped", path });
  }
  return { read, write, changes };
}

/** The sign-ins the folders reach, each named once: not again for a place inside another. */
function signInsWithin(folders: string[], places: PolicyPlaces, home: string): string[] {
  const real = (p: string) => places.real(expandTilde(p)) ?? expandTilde(p);
  const given = folders.map(real);
  // The older settings close the keychains and ~/.ssh as well: no change.
  const before = [join(home, ".ssh"), join(home, "Library", "Keychains")];
  const signIns = signInPaths(home).paths.filter((p) => !before.includes(p) && existsSync(p) && given.some((dir) => pathWithin(real(p), dir)));
  return signIns.filter((path) => !signIns.some((other) => other !== path && pathWithin(path, other)));
}

/** What Tomo runs from inside the workspace, which every group can write: closed to a group with a policy. */
function workspacePrograms(places: PolicyPlaces): string[] {
  return places.runsLater.filter((path) => pathWithin(path, places.workspaceDir) && !pathWithin(places.workspaceDir, path)
    && !places.readOnly.some((dir) => pathWithin(path, dir)) && existsSync(path));
}

function tildeShort(path: string, home: string): string {
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function shapeProblems(error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> }): PolicyProblem[] {
  return error.issues.map((i) => {
    const at = i.path.map(String);
    const name = at[0] === "files" ? `files.${at[1] === "write" || at[1] === "deny" ? at[1] : "read"}` as const
      : (["shell", "localhost", "apps", "privateMemory", "outside", "mcpServers", "subsessions", "tomoTools", "fileWrite", "memory", "budget", "model", "strictDelivery"] as const).find((n) => n === at[0]) ?? "preset";
    return { code: "shape", settings: [name], message: `${at.join(".")}${at.length ? ": " : ""}${i.message}` };
  });
}

function withoutGrants(entry: GroupPolicyEntry): GroupPolicyEntry {
  const rest = { ...entry };
  delete rest.grants;
  return rest;
}

/** One group as the page shows it. */
export function groupPolicyState(file: File, key: string, config: PolicyEditConfig, places: PolicyPlaces, otherGroups: boolean): GroupPolicyState {
  const rev = revOf(file, key);
  const policies = policiesOf(file);
  const older = olderSettingsNaming(key, file);
  const named = Object.hasOwn(policies, key);
  const odd = older.length && !named ? oddOlder(file) : [];
  if (odd.length) return { source: "older", unreadable: true, entry: {}, problems: odd, rev };
  if (older.length && !named) return { source: "older", entry: olderAsPolicy(file, key), problems: [], move: moveOf(file, key, config, places, otherGroups), rev };
  if (!named) return { source: "none", entry: {}, problems: [], rev };
  const parsed = groupPolicyEntrySchema.safeParse(policies[key]);
  if (!parsed.success) {
    return { source: "policy", unreadable: true, entry: {}, rev, problems: shapeProblems(parsed.error) };
  }
  return { source: "policy", entry: withoutGrants(canonicalPolicy(parsed.data)), rev, problems: [
    ...(older.length ? [{ code: "named_twice", settings: ["preset"] as ["preset"], message: `also named in ${older.join(", ")}; saving keeps what is here and takes it out there` }] : []),
    ...groupPolicyProblems(parsed.data, places)] };
}

export type PolicySaveResult =
  | { ok: true; entry: GroupPolicyEntry }
  | { ok: false; error: "config_unreadable" | "config_too_large" | "changed" | "older" | "unreadable" }
  /** The entry cannot be used; each problem names its setting (and its directory). */
  | { ok: false; error: "invalid"; problems: PolicyProblem[] }
  /** It opens more than the owner was asked about. */
  | { ok: false; error: "confirm"; openings: PolicyOpening[] };

export interface PolicyEditTarget { configPath: string; backupPath: string; config: PolicyEditConfig }

/** The records of the directories that are still listed, each with the access it has now. */
function keptGrants(entry: GroupPolicyEntry, grants: GroupPolicyEntry["grants"]): Pick<GroupPolicyEntry, "grants"> {
  const kept = Object.entries(grants ?? {}).flatMap(([id, grant]) => {
    const access = entry.files?.write?.includes(grant.path) ? "write" as const : entry.files?.read?.includes(grant.path) ? "read" as const : undefined;
    return access ? [[id, { ...grant, access }] as const] : [];
  });
  return kept.length ? { grants: Object.fromEntries(kept) } : {};
}

/** `file` with `key` in none of the older settings. */
function outOfOlder(file: File, key: string): File {
  const after: File = { ...file };
  if (isRecord(file.groupSandbox) && isRecord(file.groupSandbox.groups) && Object.hasOwn(file.groupSandbox.groups, key)) {
    const groups = { ...file.groupSandbox.groups };
    delete groups[key];
    after.groupSandbox = { ...file.groupSandbox, groups };
  }
  for (const name of ["groupShellAllowlist", "groupFullAccess"] as const) {
    if (Array.isArray(file[name])) after[name] = (file[name] as unknown[]).filter((k) => k !== key);
  }
  return after;
}

/** The file a write starts from. One that is not there is refused too: a page was served by this config. */
function fileToEdit(path: string): File | null {
  const file = existsSync(path) ? readConfigFile(path) : null;
  return file === null || (file.groupPolicies !== undefined && !isRecord(file.groupPolicies)) ? null : file;
}

/** Write `next` as the group's entry, everything else in the file as it was. */
function write(target: PolicyEditTarget, file: File, key: string, next: GroupPolicyEntry): PolicySaveResult {
  // What the next start could not read is not written (the older lists have no such limits).
  const shape = groupPolicyEntrySchema.safeParse(next);
  if (!shape.success) return { ok: false, error: "invalid", problems: shapeProblems(shape.error) };
  const policies = { ...policiesOf(file) };
  Object.defineProperty(policies, key, { value: next, enumerable: true, configurable: true, writable: true });
  const after: File = { ...file, groupPolicies: policies };
  if (Buffer.byteLength(`${JSON.stringify(after, null, 2)}\n`) > MAX_CONFIG_BYTES) return { ok: false, error: "config_too_large" };
  backupFileIfExistsSync(target.configPath, target.backupPath, { mode: 0o600 });
  writeJsonAtomicSync(rewriteTargetSync(target.configPath), after, { mode: 0o600 });
  return { ok: true, entry: withoutGrants(next) };
}

/**
 * `accepted`: what the owner said yes to; a save opening anything else is
 * refused with the list. Another group's broken entry does not stop it.
 * A disk error throws, with nothing written.
 */
export function saveGroupPolicy(target: PolicyEditTarget, key: string, input: { rev: string; entry: GroupPolicyEntry; accepted: readonly PolicyOpening[] }): PolicySaveResult {
  return withConfigLockSync(target.configPath, () => {
    const file = fileToEdit(target.configPath);
    if (file === null) return { ok: false, error: "config_unreadable" };
    if (revOf(file, key) !== input.rev) return { ok: false, error: "changed" };
    const named = Object.hasOwn(policiesOf(file), key);
    const older = olderSettingsNaming(key, file).length > 0;
    if (older && !named) return { ok: false, error: "older" };
    const current = groupPolicyEntrySchema.safeParse(named ? policiesOf(file)[key] : {});
    // Limits the page could not show must not go without a word.
    if (!current.success) return { ok: false, error: "unreadable" };
    const was = current.data;
    const entry = canonicalPolicy(withoutGrants(input.entry));
    const problems = groupPolicyProblems(entry, placesForFile(target.config, file));
    if (problems.length) return { ok: false, error: "invalid", problems };
    // Named twice, neither place is in force for certain: everything it opens is asked.
    const openings = policyOpenings(older ? {} : was, entry);
    const same = (a: PolicyOpening, b: PolicyOpening) => a.kind === b.kind && ("name" in a ? a.name : "") === ("name" in b ? b.name : "");
    if (openings.some((o) => !input.accepted.some((a) => same(a, o)))) return { ok: false, error: "confirm", openings };
    return write(target, outOfOlder(file, key), key, { ...entry, ...keptGrants(entry, was.grants) });
  });
}

/** One write: out of all three older settings and in here. `move` must be the proposal the owner saw. */
export function moveGroupPolicy(target: PolicyEditTarget, key: string, input: { rev: string; move: string }, otherGroups: boolean): PolicySaveResult {
  return withConfigLockSync(target.configPath, () => {
    const file = fileToEdit(target.configPath);
    if (file === null) return { ok: false, error: "config_unreadable" };
    if (revOf(file, key) !== input.rev || olderSettingsNaming(key, file).length === 0 || Object.hasOwn(policiesOf(file), key)) return { ok: false, error: "changed" };
    if (oddOlder(file).length) return { ok: false, error: "unreadable" };
    const places = placesForFile(target.config, file);
    const move = moveOf(file, key, target.config, places, otherGroups);
    if (move.id !== input.move) return { ok: false, error: "changed" };
    const problems = groupPolicyProblems(move.entry, places);
    if (problems.length) return { ok: false, error: "invalid", problems };
    // Record by record: one with something odd in it does not cost the others.
    const oldGrants = oldEntryOf(file, key)?.grants;
    const grants = Object.fromEntries(Object.entries(isRecord(oldGrants) ? oldGrants : {}).flatMap(([id, grant]) => {
      const { path, access, requestId, at } = isRecord(grant) ? grant : {};
      const one = groupPolicyEntrySchema.shape.grants.safeParse({ [id]: { path, access, ...(requestId === undefined ? {} : { requestId }), ...(at === undefined ? {} : { at }) } });
      return one.success && one.data ? Object.entries(one.data) : [];
    }));
    return write(target, outOfOlder(file, key), key, { ...move.entry, ...keptGrants(move.entry, grants) });
  });
}
