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
 * - the owner's tools: the sub-session tools (spawned from the group's own
 *   session, its tasks are the group's and report to it), Tomo's home,
 *   private people records, the claude.ai connectors;
 * - the owner's prompt, private memory included (`session-prompt.ts`), and
 *   on the owner's DM the full prompt rather than the shared one.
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
