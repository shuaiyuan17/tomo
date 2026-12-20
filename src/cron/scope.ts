import { isCanonicalDmSessionKey, isDmSessionKey, isTaskSessionKey, parseRawSessionKey, taskIdFromSessionKey } from "../sessions/keys.js";
import type { CronJob } from "./types.js";

/**
 * May `callerSessionKey` administer `job`?
 *
 * Cron jobs are addressed by the session they deliver into, but the MCP
 * server is built for the session the turn runs on, and those differ: a
 * summoned group's background turns run on the owner's `dm:` session while
 * the jobs they manage carry the group key. A naive "sessionKey must equal
 * the caller" check would leave the owner unable to touch jobs they created
 * for their own groups, and would leave jobs with no session key (legacy
 * records, jobs orphaned by a rewrite) administrable by nobody.
 *
 * The rule:
 * - the job's own session may always manage it (plain string equality, no
 *   notion of ownership);
 * - a canonical `dm:` caller is an owner, and may also manage group-keyed
 *   jobs and jobs with no session key, but never another identity's `dm:`
 *   jobs;
 * - every other caller (a group session, or a malformed `dm:`-prefixed key)
 *   may manage only its own jobs. A group must never be able to reach into a
 *   DM, another group, or an unattributed job.
 *
 * The extra authority requires `isCanonicalDmSessionKey` (`^dm:[a-z0-9_-]+$`)
 * rather than the prefix test, so a crafted key cannot claim owner powers.
 * It fails closed: an install whose identity name is not a slug (names are
 * free-form in config) keeps managing its own jobs and simply does not get
 * the cross-session privilege.
 *
 * Why any owner DM, rather than the group's own owner: no mapping from group
 * to identity exists. Config binds identities to DM chat ids, not to groups,
 * and summons (`summonGroup`) say who is currently attached to a group, not
 * who owns its jobs. Any-owner-DM is defensible: every `dm:` key belongs to
 * an identity the operator configured, the boundary Tomo enforces elsewhere
 * (private people records, recall) is DM-vs-group rather than DM-vs-DM, the
 * job still delivers only into its own session, and one identity's DM
 * touching another's DM jobs is denied. A durable group-to-identity map would
 * be tightened here, in this one function.
 *
 * `callerSessionKey === undefined` means the surface is unscoped (the CLI,
 * tests): everything is allowed. Callers that want scoping must pass a key.
 *
 * One predicate, so every cron tool (and `tomo db`'s scoped reads) shares
 * the rule rather than restating it.
 */
export function canManageJob(
  job: Pick<CronJob, "sessionKey">,
  callerSessionKey?: string,
): boolean {
  if (callerSessionKey === undefined) return true;
  const owner = job.sessionKey;
  if (owner && owner === callerSessionKey) return true;
  // Beyond its own jobs, a caller needs a well-formed owner DM key.
  if (!isCanonicalDmSessionKey(callerSessionKey)) return false;
  // Anything unattributed or group-keyed is the owner's to manage; another
  // identity's DM jobs are not. `isDmSessionKey` (the prefix test) is the
  // right check on the job's side: a job addressed to `dm:alex smith` is
  // still somebody's DM job and must stay out of reach.
  if (!owner) return true;
  return !isDmSessionKey(owner);
}

/**
 * Anything a terminal, a log line or a JSON field would rather not carry.
 * Written as a scan rather than a regex: a control-character class trips
 * `no-control-regex`, and disabling the rule to smuggle one in is worse than
 * six lines that say exactly what they reject.
 */
function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Is `key` a session key we are willing to write into the store?
 *
 * `schedule_create` takes the delivery target as free text from the model, and
 * that string is persisted, printed by `tomo cron`, logged, and later fed to
 * `canManageJob`. A key with a newline, a control character or no channel at
 * all is not a session anything can deliver to: the job would never fire.
 *
 * Accepted: a `dm:` key whose identity part is non-empty and colon-free, a
 * `<channel>:<chatId>` raw key, or a well-formed `task:<id>` sub-session key.
 * The `dm:` branch is looser than `isCanonicalDmSessionKey`: identity names
 * are free-form in config, so `dm:alex smith` is a legitimate delivery target
 * even though it is not a slug. It does not earn owner authority in
 * `canManageJob`: shape validation for storage, strict canonical form for
 * privilege.
 */
export function isStorableSessionKey(key: string): boolean {
  if (key.length === 0 || key !== key.trim()) return false;
  if (hasControlChars(key)) return false;
  if (isDmSessionKey(key)) {
    const identity = key.slice(3);
    return identity.length > 0 && !identity.includes(":");
  }
  // A sub-session's own check-back jobs (`schedule_create` from a task turn).
  if (isTaskSessionKey(key)) return taskIdFromSessionKey(key) !== undefined;
  return parseRawSessionKey(key) !== undefined;
}
