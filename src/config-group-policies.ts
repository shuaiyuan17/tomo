import { z } from "zod";
import { isRecord } from "./is-record.js";
import { groupPolicyProblems, type GroupPolicyEntry, type PolicyPlaces } from "./permissions/policy-config.js";
import { isGroupSessionKey } from "./sessions/keys.js";

/**
 * `groupPolicies` in config.json: its shape, and everything that decides
 * whether it may be used. The one reader for the start (config.ts), the
 * running daemon (permissions/sandbox-reload.ts) and an "Always allow"
 * (permissions/config-grants.ts), so none of them accepts what another refuses.
 */

export type GroupPolicies = Record<string, GroupPolicyEntry>;

// Strict: a misspelt `deny` that was dropped in silence would leave the directory open.
const paths = z.array(z.string().min(1).max(1024)).max(200);
const entrySchema = z.strictObject({
  preset: z.enum(["sandboxed", "work", "unsandboxed", "owner"]).optional(),
  files: z.strictObject({ read: paths.optional(), write: paths.optional(), deny: paths.optional() }).optional(),
  shell: z.enum(["off", "sandboxed", "unsandboxed"]).optional(),
  localhost: z.boolean().optional(),
  apps: z.boolean().optional(),
  privateMemory: z.enum(["blocked", "not-loaded", "open"]).optional(),
  outside: z.enum(["ask", "refuse"]).optional(),
  grants: z.record(z.string(), z.strictObject({
    path: z.string(),
    access: z.enum(["read", "write"]),
    requestId: z.string().optional(),
    at: z.string().optional(),
  })).optional(),
});

/** A key no chat can have would set limits on nobody, and say nothing. */
function isWholeGroupKey(key: string): boolean {
  if (!isGroupSessionKey(key) || /[\s\p{C}]/u.test(key)) return false;
  if (key.startsWith("telegram:")) return /^telegram:-\d+$/.test(key);
  return !/(:|;)$/.test(key);
}

export const groupPoliciesSchema = z.record(
  z.string().refine(isWholeGroupKey, "must be a group session key (telegram:-100…, imessage:any;+;…)"),
  entrySchema,
);

/** The older settings of the same file, as they are there (checked elsewhere). */
export interface OlderGroupSettings {
  groupSandbox?: unknown;
  groupShellAllowlist?: unknown;
  groupFullAccess?: unknown;
}

/** Which of the older settings also name `key`. */
function olderSettingsNaming(key: string, older: OlderGroupSettings): string[] {
  const groups = isRecord(older.groupSandbox) ? older.groupSandbox.groups : undefined;
  return [
    ...(isRecord(groups) && Object.hasOwn(groups, key) ? ["groupSandbox"] : []),
    ...(Array.isArray(older.groupShellAllowlist) && older.groupShellAllowlist.includes(key) ? ["groupShellAllowlist"] : []),
    ...(Array.isArray(older.groupFullAccess) && older.groupFullAccess.includes(key) ? ["groupFullAccess"] : []),
  ];
}

/**
 * `raw` as policies, or every reason it cannot be used. All or nothing: one bad
 * entry refuses the lot, so no group is left on a guess.
 *
 * A group may be named here or in the older settings, never in both: whichever
 * won, the other would go on saying something that is not so, and a reader of
 * the stricter one would believe it.
 */
export function parseGroupPolicies(raw: unknown, older: OlderGroupSettings, places: PolicyPlaces):
  { ok: true; policies: GroupPolicies } | { ok: false; problems: string[] } {
  if (raw === undefined) return { ok: true, policies: {} };
  const shape = groupPoliciesSchema.safeParse(raw);
  if (!shape.success) {
    return { ok: false, problems: shape.error.issues.map((i) => {
      const [key, ...rest] = i.path.map(String);
      return `${key === undefined ? "" : `["${key}"]`}${rest.length ? `.${rest.join(".")}` : ""}${i.path.length ? ": " : ""}${i.message}`;
    }) };
  }
  const problems = Object.entries(shape.data).flatMap(([key, entry]) => [
    ...olderSettingsNaming(key, older).map((name) => `["${key}"]: also named in ${name}. A group's access is set in one place: remove it from ${name}, or from groupPolicies`),
    ...groupPolicyProblems(entry, places).map((p) => `["${key}"]: ${p.message}`),
  ]);
  return problems.length ? { ok: false, problems } : { ok: true, policies: shape.data };
}

/** The groups a policy makes the owner's equal. Decided at the start only, like `groupFullAccess`. */
export function ownerPolicyGroups(policies: GroupPolicies): string[] {
  return Object.keys(policies).filter((key) => policies[key]!.preset === "owner");
}
