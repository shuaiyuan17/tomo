/**
 * What the owner reads about a group's permission request (src/permissions/broker.ts).
 * The reply words ("ok", "可", "always", "no"…) and "revoke G-…" are the parser's and stay as they are.
 * What the requesting agent is told (outcomeText) is model-facing and not here.
 */
export const permissions = {
  access: { read: "read", write: "read and write" },
  // The full request, in the owner's private chat only.
  owner: "🔐 Permission request {{code}} from the group “{{group}}”: {{access}} {{path}}\nAgent's reason: {{reason}}\nReply to this message: ok to allow once, always to always allow, no to deny ({{minutes}} min).",
  ownerAction: "🔐 Permission request {{code}} from the group “{{group}}”: {{summary}}{{excerpt}}\nReply to this message: ok to allow, no to deny ({{minutes}} min).",
  // The one line the group sees: the kind of thing and the code, nothing of the request itself.
  group: "🔐 {{what}} needs the owner's OK ({{code}}{{details}}). Owner: reply ok (once), always or no to this message within {{minutes}} min.",
  groupAction: "🔐 {{what}} needs the owner's OK ({{code}}{{details}}). Owner: reply ok or no to this message within {{minutes}} min.",
  detailsOnWeb: ", details on the web",
  kind: {
    read: "Reading a file or folder", write: "Changing a file or folder", memory: "Changing memory",
    spawnTask: "Starting a background task", task: "Managing a background task", other: "A tool call",
  },
  action: {
    spawnTask: "start a background task: “{{title}}”",
    memoryWrite: "change a memory file ({{tool}}): {{path}}", memoryMove: "move the memory file {{from}} to {{to}}",
  },
  unverified: "The original permission message could not be verified. Request denied.",
  truncated: "(truncated, full text on the web)",
  allowedAction: "Allowed ({{code}}): {{summary}}. Running it now.",
  allowedOnce: "Allowed once ({{code}}): this group may {{access}} {{path}} for one turn, with file tools (not the shell).",
  allowedAlways: "Always allowed ({{code}}): this group may {{access}} {{path}}. Saved to its sandbox config as {{grant}}; send \"revoke {{grant}}\" in your private chat to take it back.",
  denied: "Denied ({{code}}).",
  // The same receipts in the group: the code, not what was allowed.
  groupAllowedOnce: "Allowed once ({{code}}).",
  groupAllowedAction: "Allowed ({{code}}). Running it now.",
  groupAllowedAlways: "Always allowed ({{code}}). Send \"revoke {{grant}}\" in your private chat to take it back.",
  revokeUnknown: "No \"always allow\" has the id {{grant}}, so nothing was revoked.",
  revoked: "Revoked {{grant}}: {{group}} can no longer reach {{path}}.",
  revokeFailed: "Could not revoke {{grant}}: the config file could not be written.",
  closedLate: "Permission request {{code}} is no longer open (it was answered or it expired). Nothing changed.",
  unanswerable: "Permission request {{code}} is closed and nothing was done: a reply to it can't be matched here, and the web page is not available.",
  closed: "Permission request {{code}} is no longer open. Nothing changed.",
  policyRefused: "config.json changed, but its group settings cannot be used, so what was in force for every group stays:\n{{problems}}",
  policyWithheld: "Tomo started, but part of groupPolicies no longer fits what is on disk, so it was left out:\n{{problems}}\nPut the directory right or change config.json, then restart.",
  policyWithheldClosed: "{{group}}: {{problem}}. What it was to be kept from can't be held, so this group has no shell and no file access for now.",
  policyWithheldDirectory: "{{group}}: {{problem}}. It is not given to this group for now.",
  policyWithheldMore: "… and {{number}} more (in the log).",
  groupMcpOff: "MCP servers are now set for each group, and off until you open one. They run outside the sandbox with your access, so a group could reach your private data through them.\n\nThese groups can no longer use them:\n{{groups}}\n\nServers: {{servers}}\n\nTo open one for a group, list it in config.json (a group that already has an entry in groupPolicies gets mcpServers added to that entry). It counts from the group's next message, no restart needed (one that comes with a plugin or .mcp.json needs a restart):\n{{example}}",
  groupMcpOffMove: "MCP servers are now set for each group, and off until you open one. They run outside the sandbox with your access, so a group could reach your private data through them.\n\nThese groups can no longer use them:\n{{groups}}\n\nServers: {{servers}}\n\nTo open one for a group, list it in config.json (a group that already has an entry in groupPolicies gets mcpServers added to that entry). It counts from the group's next message, no restart needed (one that comes with a plugin or .mcp.json needs a restart):\n{{example}}\n\nA group listed in groupSandbox has to be moved to groupPolicies for this: its extraRead becomes files.read, its extraWrite files.write.",
  groupMcpWhileSummoned: "{{name}} (only while the group is summoned into your chat)",
  groupMcpMore: "… and {{number}} more.",
  policyNeedsRestart: "config.json changed which groups are treated as you (preset \"owner\"): {{groups}}. That takes effect after a restart. Until then, a group just added keeps the limits of a group with no setting, and one just removed keeps your access.",
  alwaysUnwritable: "Could not save \"always allow\" for {{code}}: the config file could not be written, or this group's policy cannot hold it. The request is still open; reply again, or allow once.",
} as const;
