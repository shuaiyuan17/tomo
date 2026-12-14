/**
 * `groupFullAccess`: groups the owner treats as themselves.
 *
 * A turn that belongs to a listed group (`Agent.fullAccessGroup`: the
 * group's own session, or the group summoned into the owner's DM) is
 * handled as the owner's own turn:
 * - no private-memory bar (`privateMemoryBarFor` returns null): the shell is
 *   not sandboxed, the file tools and the memory tools reach everything the
 *   owner's do (`memory/private/`, `data/`, other groups' memory, MEMORY.md),
 *   attachments are not filtered, and nothing is put to the owner as a
 *   permission request (there is nothing left to ask for);
 * - the owner's tools: on the group's own session the sub-session tools
 *   (its tasks are the group's and report to it), Tomo's home and the
 *   claude.ai connectors; summoned into the owner's DM, the owner's tasks
 *   and private people records (internal-server.ts `isOwnAudience`);
 * - on its own session the owner's prompt, private memory included
 *   (`session-prompt.ts`). Summoned into the DM it keeps the shared prompt
 *   the owner's own turns get during a summon, and `Agent.isOwnAudienceTurn`
 *   stays false: notes for the owner alone and web steering wait for the
 *   owner's own turn.
 *
 * What stays: slash commands from anyone but the owner are ignored (that is
 * about who the owner is, not about access), and `request_credential` is the
 * owner's own DM only (the value is typed as the next message in the chat the
 * turn came from, which for a group is the group). A turn another
 * conversation is steering (another group's delegate, which proactive-send
 * refuses; a mixed batch) gets nothing from the list.
 *
 * Off by default. Meant for an instance that keeps nothing private, or a
 * group whose members the owner trusts with everything.
 */

/** Is `groupKey` listed in `groupFullAccess`? */
export function hasGroupFullAccess(groupKey: string | undefined, list: readonly string[] | undefined): boolean {
  return typeof groupKey === "string" && groupKey.length > 0 && Array.isArray(list) && list.includes(groupKey);
}
