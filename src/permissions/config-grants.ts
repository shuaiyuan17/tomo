import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { withConfigLockSync } from "../config-file.js";
import { backupFileIfExistsSync, readJsonObjectForRewriteSync, rewriteTargetSync, writeJsonAtomicSync } from "../fs-utils.js";
import { parseGroupPolicies, type GroupPolicies } from "../config-group-policies.js";
import { isRecord } from "../is-record.js";
import { log } from "../logger.js";
import type { GroupPolicyEntry } from "./policy-config.js";
import { configuredPrograms, placesFor } from "./policy-places.js";
import { randomInt } from "node:crypto";
import type { GroupGrantRecord, GroupSandboxConfig, GroupSandboxEntry } from "../agent/group-fs-policy.js";
import type { PermissionAccess } from "./broker.js";

/**
 * Writes an "Always allow" into config.json and takes it back.
 *
 * Same discipline as every other daemon-side config writer (model-switch.ts,
 * group activation): the shared config lock, the file re-read inside it (a
 * config.json that will not read, a dangling link included, refuses the
 * grant), a backup, an atomic 0600 write through a symlink. The live config object is updated after the
 * file, so the next tool call's `groupSandbox` getter sees the change; a
 * failed write leaves both untouched.
 *
 * A group with a `groupPolicies` entry has its grants written there, into
 * `files.read` / `files.write`, and the whole setting passes the check a start
 * would give it before anything is written. Any other group's go to
 * `groupSandbox`: a grant never moves a group from one setting to the other,
 * which would leave it named in both.
 *
 * A group on the legacy `groupShellAllowlist` (no entry in
 * `groupSandbox.groups`) keeps `unsandboxed: true` when an entry is created
 * for it, so writing a grant can never quietly sandbox a trusted group.
 */
export interface GrantTarget {
  configPath: string;
  backupPath: string;
  /** The live config: `groupSandbox` and the legacy list it is read with. */
  live: { groupSandbox: GroupSandboxConfig; groupShellAllowlist?: readonly string[]; groupPolicies?: GroupPolicies } & Parameters<typeof placesFor>[0];
}

/** Where grant records are kept: either setting. */
export interface GrantRecords { groupSandbox: GroupSandboxConfig; groupPolicies?: GroupPolicies }

function recordsOf(config: GrantRecords): Array<[groupKey: string, grants: Record<string, GroupGrantRecord>]> {
  return [...Object.entries(config.groupPolicies ?? {}), ...Object.entries(config.groupSandbox.groups)].map(([key, entry]) => [key, entry.grants ?? {}]);
}

type RawEntry = Partial<GroupSandboxEntry> & Record<string, unknown>;

function groupsOf(cfg: Record<string, unknown>): Record<string, RawEntry> {
  const sandbox = (cfg.groupSandbox ?? {}) as { groups?: Record<string, RawEntry> };
  sandbox.groups ??= {};
  cfg.groupSandbox = sandbox;
  return sandbox.groups;
}

function update(target: GrantTarget, edit: (groups: Record<string, RawEntry>, legacy: readonly string[]) => boolean): boolean {
  try {
    mkdirSync(dirname(target.configPath), { recursive: true });
    let changed = false;
    withConfigLockSync(target.configPath, () => {
      const cfg = readJsonObjectForRewriteSync(target.configPath);
      const legacy = Array.isArray(cfg.groupShellAllowlist) ? cfg.groupShellAllowlist as string[] : [];
      changed = edit(groupsOf(cfg), legacy);
      if (!changed) return;
      backupFileIfExistsSync(target.configPath, target.backupPath, { mode: 0o600 });
      writeJsonAtomicSync(rewriteTargetSync(target.configPath), cfg, { mode: 0o600 });
    });
    // The file is the record; the live object follows it either way, so a
    // grant already on disk (hand-edited) still takes effect now.
    edit(target.live.groupSandbox.groups as Record<string, RawEntry>, target.live.groupShellAllowlist ?? []);
    return true;
  } catch (err) {
    log.error({ err }, "Could not update groupSandbox in config.json");
    return false;
  }
}

/**
 * Edit the group's `groupPolicies` entry in the file, if the file or the live
 * config has one; undefined: neither has, and the grant belongs in
 * `groupSandbox`. The result is checked as a start would check it, under the
 * lock, so what is written is what will be read back. A failure leaves file
 * and live config as they were.
 *
 * `takesAway`: a revoke goes through also when the file has something else
 * wrong with it (another group's entry, an edit half done): the path comes out
 * of the file, and out of the settings in force.
 */
function updatePolicy(target: GrantTarget, groupKey: string, edit: (entry: GroupPolicyEntry) => boolean, opts: { takesAway: boolean }): boolean | undefined {
  const withoutIt = (): GroupPolicies => {
    const policies = structuredClone(target.live.groupPolicies ?? {});
    if (policies[groupKey]) edit(policies[groupKey]);
    return policies;
  };
  try {
    let found = Object.hasOwn(target.live.groupPolicies ?? {}, groupKey);
    let next: GroupPolicies | undefined;
    withConfigLockSync(target.configPath, () => {
      const cfg = readJsonObjectForRewriteSync(target.configPath);
      const policies = cfg.groupPolicies as GroupPolicies | undefined;
      const entry = isRecord(policies) && Object.hasOwn(policies, groupKey) ? policies[groupKey] : undefined;
      if (!isRecord(entry)) {
        // Nothing in the file to take out; what is in force still has it.
        if (found && opts.takesAway) { next = withoutIt(); return; }
        if (found) throw new Error(`${groupKey} is no longer in groupPolicies`);
        return;
      }
      found = true;
      const changed = edit(entry);
      const parsed = parseGroupPolicies(policies, cfg, placesFor({ ...target.live, programPaths: [...(target.live.programPaths ?? []), ...configuredPrograms(cfg, process.env, undefined, target.live.workspaceDir)] }, { deep: true, file: cfg }));
      if (parsed.ok) next = parsed.policies;
      else if (!opts.takesAway) throw new Error(`groupPolicies would not be usable: ${parsed.problems.join("; ")}`);
      else next = withoutIt();
      if (!changed) return;
      backupFileIfExistsSync(target.configPath, target.backupPath, { mode: 0o600 });
      writeJsonAtomicSync(rewriteTargetSync(target.configPath), cfg, { mode: 0o600 });
    });
    if (!found) return undefined;
    if (next) target.live.groupPolicies = next;
    return true;
  } catch (err) {
    // The file could not be changed, and is reported so: its grant is back once it is read again. Closed until then.
    if (opts.takesAway && Object.hasOwn(target.live.groupPolicies ?? {}, groupKey)) target.live.groupPolicies = withoutIt();
    log.error({ err, groupKey }, "Could not update groupPolicies in config.json");
    return false;
  }
}

/** Grant id alphabet: no I/O/0/1. `G-` plus six of these. */
const GRANT_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** A grant id not used by any group in `config` (or in the file, checked again under the lock). */
export function newGrantId(config: GrantRecords): string {
  const taken = new Set(recordsOf(config).flatMap(([, grants]) => Object.keys(grants)));
  for (;;) {
    let id = "G-";
    for (let i = 0; i < 6; i++) id += GRANT_ALPHABET[randomInt(GRANT_ALPHABET.length)];
    if (!taken.has(id)) return id;
  }
}

/** The grant with this id, wherever it is. */
export function findGrant(config: GrantRecords, grantId: string): { groupKey: string; grant: GroupGrantRecord } | undefined {
  for (const [groupKey, grants] of recordsOf(config)) {
    const grant = Object.hasOwn(grants, grantId) ? grants[grantId] : undefined;
    if (grant) return { groupKey, grant };
  }
  return undefined;
}

/** The grant a request made, if it is in config (a crash between the config write and the ledger leaves only this). */
export function grantForRequest(config: GrantRecords, requestId: string): { groupKey: string; grantId: string; grant: GroupGrantRecord } | undefined {
  for (const [groupKey, grants] of recordsOf(config)) {
    for (const [grantId, grant] of Object.entries(grants)) {
      if (grant.requestId === requestId) return { groupKey, grantId, grant };
    }
  }
  return undefined;
}

/**
 * Add `path` to the group's `extraRead` (read) or `extraWrite` (write), with a
 * grant record under `grantId` saying which request made it. The record is
 * written in the same atomic write as the path, so the two cannot disagree.
 */
export function persistGroupGrant(groupKey: string, access: PermissionAccess, path: string, target: GrantTarget,
  grant?: { id: string; requestId?: string; at?: string }): boolean {
  const record = (id: string): GroupGrantRecord | undefined => grant?.id !== id ? undefined
    : { path, access, ...(grant.requestId ? { requestId: grant.requestId } : {}), ...(grant.at ? { at: grant.at } : {}) };
  const inPolicy = updatePolicy(target, groupKey, (entry) => {
    const files = entry.files ??= {};
    const list = files[access] ??= [];
    let changed = false;
    if (!list.includes(path)) { list.push(path); changed = true; }
    if (grant && !entry.grants?.[grant.id]) { (entry.grants ??= {})[grant.id] = record(grant.id)!; changed = true; }
    return changed;
  }, { takesAway: false });
  if (inPolicy !== undefined) return inPolicy;
  return update(target, (groups, legacy) => {
    const entry = groups[groupKey] ??= { extraRead: [], extraWrite: [], unsandboxed: legacy.includes(groupKey) };
    const field = access === "write" ? "extraWrite" : "extraRead";
    const list = Array.isArray(entry[field]) ? entry[field] as string[] : [];
    entry[field] = list;
    if (!Array.isArray(entry.extraRead)) entry.extraRead = [];
    if (!Array.isArray(entry.extraWrite)) entry.extraWrite = [];
    if (typeof entry.unsandboxed !== "boolean") entry.unsandboxed = false;
    let changed = false;
    if (!list.includes(path)) { list.push(path); changed = true; }
    if (grant) {
      const records = (entry.grants && typeof entry.grants === "object" ? entry.grants : {}) as Record<string, GroupGrantRecord>;
      if (!records[grant.id]) {
        records[grant.id] = record(grant.id)!;
        entry.grants = records;
        changed = true;
      }
    }
    return changed;
  });
}

/** Remove `path` from the group's directories, read and write, and the grant records for it. */
export function revokeGroupGrant(groupKey: string, path: string, target: GrantTarget): boolean {
  const inPolicy = updatePolicy(target, groupKey, (entry) => {
    let changed = false;
    for (const access of ["read", "write"] as const) {
      const list = entry.files?.[access];
      if (!list?.includes(path)) continue;
      entry.files![access] = list.filter((p) => p !== path);
      changed = true;
    }
    for (const [id, g] of Object.entries(entry.grants ?? {})) if (g.path === path) { delete entry.grants![id]; changed = true; }
    // `work` is refused without a directory, and a revoke must never be: the same limits under their own name.
    if (changed && entry.preset === "work" && !entry.files?.write?.length) entry.preset = "sandboxed";
    return changed;
  }, { takesAway: true });
  if (inPolicy !== undefined) return inPolicy;
  return update(target, (groups) => {
    const entry = groups[groupKey];
    if (!entry) return false;
    let changed = false;
    for (const field of ["extraRead", "extraWrite"] as const) {
      const list = entry[field];
      if (!Array.isArray(list) || !list.includes(path)) continue;
      entry[field] = list.filter((p) => p !== path);
      changed = true;
    }
    if (entry.grants && typeof entry.grants === "object") {
      const records = entry.grants as Record<string, GroupGrantRecord>;
      for (const [id, g] of Object.entries(records)) {
        if (g?.path === path) { delete records[id]; changed = true; }
      }
    }
    return changed;
  });
}
