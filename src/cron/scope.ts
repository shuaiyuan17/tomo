import { isCanonicalDmSessionKey, isDmSessionKey, isTaskSessionKey, parseRawSessionKey, taskIdFromSessionKey } from "../sessions/keys.js";
import type { CronJob } from "./types.js";

/**
 * May `callerSessionKey` administer `job`? A summoned group's turns run on
 * the owner's `dm:` session while its jobs carry the group key, so equality
 * alone is not enough. The job's own session always may; a canonical `dm:`
 * caller (`isCanonicalDmSessionKey`, so a crafted key cannot claim it; a
 * non-slug owner name just loses the privilege) may also manage group-keyed
 * and unattributed jobs, never another identity's DM jobs; anyone else only
 * its own. No group-to-owner map exists, hence any owner DM. Undefined caller:
 * unscoped (CLI, tests).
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
  // The prefix test on the job's side: `dm:alex smith` is still a DM job.
  if (!owner) return true;
  return !isDmSessionKey(owner);
}

/** A scan, not a regex: a control-character class trips `no-control-regex`. */
function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * The model's free-text delivery target is persisted, printed, logged and
 * scoped, so control characters and channel-less keys are refused. A `dm:`
 * key needs only a non-empty colon-free name (names are free-form), looser
 * than the canonical form owner authority requires.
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
