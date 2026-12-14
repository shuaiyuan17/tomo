import type { ToolText } from "../mcp/subsession-tools.js";

/**
 * `groupFullAccess`: groups the owner lets act without asking.
 *
 * WHAT IT OPENS, for a turn that belongs to exactly one listed group (its own
 * session, or the group summoned into the owner's DM):
 * - its shell runs unsandboxed, as `groupSandbox.groups[key].unsandboxed`
 *   (folded in by `effectiveGroupSandbox`);
 * - every call that would be put to the owner as a permission request
 *   (`PermissionBroker.requestAction`: a memory write or move outside the
 *   group's folder, a summoned group's `task_spawn`…) runs at once instead,
 *   exactly as it would have run once allowed;
 * - the memory tools write outside the group's folder without asking.
 *
 * WHAT IT LEAVES SHUT. Everything the guards refuse rather than ask about:
 * `memory/private/`, Tomo's `data/`, another group's memory folder,
 * `MEMORY.md` and the other core files (the memory store's rules), the file
 * tools' private-memory guards, credentials, non-owner slash commands. A turn
 * no single group can be held to (a batch spanning several chats) gets
 * nothing from it, and neither does a turn another chat started on the
 * listed group's session (a delegate) or work no live turn of the group's
 * is behind: `Agent.fullAccessGroup` judges the turn's audience, not the
 * session key, and fails closed.
 */

/** Is `groupKey` listed in `groupFullAccess`? */
export function hasGroupFullAccess(groupKey: string | undefined, list: readonly string[] | undefined): boolean {
  return typeof groupKey === "string" && groupKey.length > 0 && Array.isArray(list) && list.includes(groupKey);
}

export type AskOwnerRequest = { tool: string; summary: string; detail?: string };
/**
 * `run` makes the held call and returns its text, for the result turn of an
 * allowed request. `direct`, when given, makes the same call and returns the
 * tool's own result (its error flag kept): what a full-access group gets.
 */
export type AskOwner = (request: AskOwnerRequest, run: () => Promise<string>, direct?: () => Promise<ToolText>) => Promise<ToolText | undefined>;

/**
 * The `askOwner` a session's tools get: for a full-access group the held call
 * runs now and its result is the tool's; otherwise it goes to `ask` (the
 * permission request). `group` is the one group the turn belongs to, or
 * undefined (nobody can be asked: the caller's refusal stands).
 */
export function askOwnerUnlessFullAccess(deps: {
  group: () => string | undefined;
  fullAccess: (groupKey: string) => boolean;
  ask: (groupKey: string, request: AskOwnerRequest, run: () => Promise<string>) => Promise<ToolText>;
}): AskOwner {
  return async (request, run, direct) => {
    const groupKey = deps.group();
    if (!groupKey) return undefined;
    if (deps.fullAccess(groupKey)) return direct ? direct() : { content: [{ type: "text", text: await run() }] };
    return deps.ask(groupKey, request, run);
  };
}
