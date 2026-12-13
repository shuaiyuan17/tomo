/**
 * What the owner reads about a group's permission request (src/permissions/broker.ts).
 * The reply words ("ok", "可", "always", "no"…) and "revoke G-…" are the parser's and stay as they are.
 * What the requesting agent is told (outcomeText) is model-facing and not here.
 */
export const permissions = {
  access: { read: "read", write: "read and write" },
  group: "🔐 Permission request: {{access}} {{path}}\nScope: this group. Reason (from the agent, not verified): {{reason}}\nOwner, use Reply on this message: \"ok\" allows once (file tools only; the shell needs always), \"always\" always allows, \"no\" denies. Expires in {{minutes}} min.",
  action: {
    spawnTask: "start a background task: “{{title}}”",
    memoryWrite: "change a memory file ({{tool}}): {{path}}", memoryMove: "move the memory file {{from}} to {{to}}",
  },
  scope: {
    owner: "Scope: your own task (local tasks can read private memory).",
    group: "Scope: one group write; private memory and core files stay blocked.",
  },
  cardAction: "🔐 Permission request: {{summary}}\n{{scope}}{{excerpt}}\nReview and allow only on the full web card. Reply “no” here to deny. Expires in {{minutes}} min.",
  cardRequired: "This message shows only an excerpt. Review and approve the complete call on the web card.",
  unverified: "The original permission message could not be verified. Request denied.",
  groupAction: "🔐 Permission request: {{summary}}\n{{scope}}{{excerpt}}\nOwner, use Reply on this message: \"ok\" allows it (this once), \"no\" denies. Expires in {{minutes}} min.",
  moreOnCard: "(cut here: the whole call is on the web card)",
  allowedAction: "Allowed ({{code}}): {{summary}}. Running it now.",
  allowedOnce: "Allowed once ({{code}}): this group may {{access}} {{path}} for one turn, with file tools (not the shell).",
  allowedAlways: "Always allowed ({{code}}): this group may {{access}} {{path}}. Saved to its sandbox config as {{grant}}; send \"revoke {{grant}}\" in your private chat to take it back.",
  denied: "Denied ({{code}}).",
  revokeUnknown: "No \"always allow\" has the id {{grant}}, so nothing was revoked.",
  revoked: "Revoked {{grant}}: {{group}} can no longer reach {{path}}.",
  revokeFailed: "Could not revoke {{grant}}: the config file could not be written.",
  closedLate: "Permission request {{code}} is no longer open (it was answered or it expired). Nothing changed.",
  closed: "Permission request {{code}} is no longer open. Nothing changed.",
  alwaysUnwritable: "Could not save \"always allow\" for {{code}}: the config file could not be written. The request is still open; reply again, or allow once.",
} as const;
