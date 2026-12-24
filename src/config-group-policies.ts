import { z } from "zod";
import { isRecord } from "./is-record.js";
import { groupPolicyProblems, type GroupPolicyEntry, type PolicyPlaces, type PolicyProblem } from "./permissions/policy-config.js";
import { isGroupSessionKey } from "./sessions/keys.js";

/** The one reader for start, reload and "Always allow", so none accepts what another refuses. */

export type GroupPolicies = Record<string, GroupPolicyEntry>;

// Strict: a misspelt `deny` that was dropped in silence would leave the directory open.
const paths = z.array(z.string().min(1).max(1024)).max(200);
/** One entry, its shape alone. */
export const groupPolicyEntrySchema = z.strictObject({
  preset: z.enum(["sandboxed", "work", "unsandboxed", "owner", "qa"]).optional(),
  files: z.strictObject({ read: paths.optional(), write: paths.optional(), deny: paths.optional() }).optional(),
  shell: z.enum(["off", "sandboxed", "unsandboxed"]).optional(),
  localhost: z.boolean().optional(),
  apps: z.boolean().optional(),
  privateMemory: z.enum(["blocked", "not-loaded", "open"]).optional(),
  outside: z.enum(["ask", "refuse"]).optional(),
  mcpServers: z.array(z.string().min(1).max(160)).max(100).optional(),
  subsessions: z.boolean().optional(),
  // Any string here: an unknown name is refused by the check, with a message that names it.
  tomoTools: z.strictObject({ deny: z.array(z.string().min(1).max(80)).max(100).optional() }).optional(),
  fileWrite: z.boolean().optional(),
  memory: z.strictObject({ visible: z.array(z.string().max(200)).max(100).optional(), core: z.boolean().optional() }).optional(),
  // Any number and name here: the check says what is wrong with them.
  budget: z.strictObject({ dailyUsd: z.number().optional() }).optional(),
  model: z.string().max(200).optional(),
  strictDelivery: z.boolean().optional(),
  grants: z.record(z.string(), z.strictObject({
    path: z.string(),
    access: z.enum(["read", "write"]),
    requestId: z.string().optional(),
    at: z.string().optional(),
  })).optional(),
});

/** A key no chat can have would set limits on nobody, and say nothing. */
export function isWholeGroupKey(key: string): boolean {
  if (!isGroupSessionKey(key) || /[\s\p{C}]/u.test(key)) return false;
  if (key.startsWith("telegram:")) return /^telegram:-\d+$/.test(key);
  return !/(:|;)$/.test(key);
}

const groupPoliciesSchema = z.record(
  z.string().refine(isWholeGroupKey, "must be a group session key (telegram:-100…, imessage:any;+;…)"),
  groupPolicyEntrySchema,
);

/** The older settings of the same file, as they are there (checked elsewhere). */
export interface OlderGroupSettings {
  groupSandbox?: unknown;
  groupShellAllowlist?: unknown;
  groupFullAccess?: unknown;
}

/** Which of the older settings also name `key`. */
export function olderSettingsNaming(key: string, older: OlderGroupSettings): string[] {
  const groups = isRecord(older.groupSandbox) ? older.groupSandbox.groups : undefined;
  return [
    ...(isRecord(groups) && Object.hasOwn(groups, key) ? ["groupSandbox"] : []),
    ...(Array.isArray(older.groupShellAllowlist) && older.groupShellAllowlist.includes(key) ? ["groupShellAllowlist"] : []),
    ...(Array.isArray(older.groupFullAccess) && older.groupFullAccess.includes(key) ? ["groupFullAccess"] : []),
  ];
}

/** `groupPolicies` read and judged: in force, or why not (with what the disk alone withholds, when that is all). */
export type GroupPoliciesParse = { ok: true; policies: GroupPolicies } | { ok: false; problems: string[]; fromDisk?: FromDisk };

/**
 * All or nothing: one bad entry refuses the lot. A group may be named here or
 * in the older settings, never both, or one would say what is not so.
 */
export function parseGroupPolicies(raw: unknown, older: OlderGroupSettings, places: PolicyPlaces): GroupPoliciesParse {
  if (raw === undefined) return { ok: true, policies: {} };
  const shape = groupPoliciesSchema.safeParse(raw);
  if (!shape.success) {
    return { ok: false, problems: shape.error.issues.map((i) => {
      const [key, ...rest] = i.path.map(String);
      return `${key === undefined ? "" : `["${key}"]`}${rest.length ? `.${rest.join(".")}` : ""}${i.path.length ? ": " : ""}${i.message}`;
    }) };
  }
  const found = Object.entries(shape.data).flatMap(([groupKey, entry]) => groupPolicyProblems(entry, places).map((problem) => ({ groupKey, problem })));
  const twice = Object.keys(shape.data).flatMap((key) => olderSettingsNaming(key, older)
    .map((name) => `["${key}"]: also named in ${name}. A group's access is set in one place: remove it from ${name}, or from groupPolicies`));
  const problems = [...twice, ...found.map(({ groupKey, problem }) => `["${groupKey}"]: ${problem.message}`)];
  if (!problems.length) return { ok: true, policies: shape.data };
  return { ok: false, problems, ...(twice.length === 0 && found.every(({ problem }) => problem.fromDisk) ? { fromDisk: { policies: shape.data, found } } : {}) };
}

/** Set when every problem comes from the disk and none from what is written. */
export interface FromDisk { policies: GroupPolicies; found: Array<{ groupKey: string; problem: PolicyProblem }> }

/** What the start left out because the disk had changed, for the owner. `closed`: the group has no shell and no file tools. */
export interface WithheldDirectory { groupKey: string; message: string; closed: boolean }

/**
 * At a start, what is wrong as written refuses it; what only the disk makes
 * wrong must not keep Tomo down: that directory is left out, and a group whose
 * deny cannot be held is closed altogether. Reload and Always allow refuse both.
 */
export function startGroupPolicies(raw: unknown, older: OlderGroupSettings, places: PolicyPlaces):
  { ok: true; policies: GroupPolicies; withheld: WithheldDirectory[] } | { ok: false; problems: string[] } {
  const parsed = parseGroupPolicies(raw, older, places);
  if (parsed.ok) return { ...parsed, withheld: [] };
  if (!parsed.fromDisk) return parsed;
  return { ok: true, ...withoutFromDisk(parsed.fromDisk) };
}

/** The policies with what the disk makes wrong left out or closed, and the list of it. */
export function withoutFromDisk(from: FromDisk): { policies: GroupPolicies; withheld: WithheldDirectory[] } {
  const policies = structuredClone(from.policies);
  const withheld = from.found.map(({ groupKey, problem }): WithheldDirectory => {
    const entry = policies[groupKey]!;
    const list = problem.settings[0] === "files.read" ? "read" : problem.settings[0] === "files.write" ? "write" : undefined;
    if (list) entry.files![list] = entry.files![list]!.filter((path) => path !== problem.path);
    else entry.closed = true;
    return { groupKey, message: problem.message, closed: list === undefined };
  });
  return { policies, withheld };
}

/** The groups a policy makes the owner's equal. Decided at the start only, like `groupFullAccess`. */
export function ownerPolicyGroups(policies: GroupPolicies): string[] {
  return Object.keys(policies).filter((key) => policies[key]!.preset === "owner");
}
