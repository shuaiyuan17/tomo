# Spaces: design

Status: built in this PR, as agreed in review. What the page does: `docs/web-ui.md`, "Spaces".

## What a space is

A conversation the owner creates and names, beside the main DM: in effect a group whose only member is the owner. Each space is its own session, `space:<id>`, with its own instructions. By default a turn carries only those instructions: no persona files, no memory, no tools. Each of those can be opened per space later; this PR builds none of the switches. A space can be pinned to the sidebar or not.

A first space might be "Rewrite": paste a draft, get it back in the owner's voice (`docs/examples/space-rewrite.example.md` is an example; nobody's real instructions ship in the repository).

How a space links to the main DM (shared memory, forwarding, hand-offs) is a later design. Here a space stands alone: it reads and writes no memory, and nothing moves between it and the DM.

## How it follows groups

| | Groups today | Spaces |
|---|---|---|
| Key | `<channel>:<chatId>`, `isGroupSessionKey` | `space:<id>` (`src/sessions/keys.ts`: `isSpaceSessionKey`, `sessionKind` → `"space"`, excluded from `parseRawSessionKey` so it never becomes a private reply target) |
| Session flow | `InboundDispatcher.enqueueMessage` → `router.resolve` → `TurnRunner` → runtime | the same; the web message names the space (`router.ts` `isAllowed` / `resolve`, `inbound-dispatcher.ts`) |
| Runtime | Claude, or OpenCode with `runtimes.opencode.groups` | Claude or OpenCode on a listed model: owner-only, so `chooseRuntime` (`runtime/select.ts`) treats it like the owner's DM |
| Transcript, registry | `_sessions.json` entry, `transcriptFileStem(key)` | the same, nothing new |
| Title, list | `chatTitle` on the registry entry, set from inbound | `data/spaces/spaces.json` (id, title, pinned), since a space exists before its first message; the daemon alone writes it, under `file-lock.ts`; the web process reads it for the catalog |
| Instructions | (none) | `data/spaces/<id>/INSTRUCTIONS.md`, written by the daemon |
| Prompt | `buildSystemPrompt` with the shared variant | `buildSessionPrompt` (`agent/session-prompt.ts`) takes the space's instructions as its static prompt, as sub-sessions take theirs; `# SESSION` and `# RUNTIME` stay |
| Tools | per group policy | none: `tools: []`, no `tomo-internal`, no external MCP, plugins, skills or CLAUDE.md (`sdk-options.ts`); on OpenCode `builtinTools: []`, `tools: []` (`opencode-wiring.ts`) |
| Compaction | LCM | the runtime's own, as sub-sessions (`usesLcmCompact` false): LCM nudges call tools a space does not have |
| Web list | session picker (`data.ts` `catalog()`, `sidebar.tsx` `SessionPicker`), read-only | the same picker, writable (`WebSession.kind` `"space"`); a pinned space also gets its own sidebar line |
| Web writes | refused | owner only: `api/chat.ts` and `WebChannel.receiveOne` accept the owner's DM or a space |
| Delivery | not live in the web; read back from the transcript | as the owner's web turns: block by block to the request (`WebChannel.deliver`, the receipt carries the space's session id); the request journal records the space, so an interrupted request is shown and told only there |
| Instructions change | (none) | saving starts the space's next conversation, as `/new` would: the SDK resends a conversation's first prompt on every resume |

## Security

- **Owner only.** Writes behind the owner gate; spaces are listed only to the signed-in browser. No group, sub-session or chat channel has a route into a space.
- **No tools.** A turn cannot read files, run commands, read memory or send anything, whatever the pasted text says. Defence in depth: `buildTomoInternalTools` and the external MCP list return nothing for a space key even if the options were changed.
- **Where the data lives.** `data/` is closed to sandboxed groups like the rest of Tomo's state. An unsandboxed group's shell can read `~/.tomo/data`, spaces included, exactly as it can read the DM transcripts there today. This is "no worse than now", not a protection.
- **No per-token deltas on the shared stream.** Replies go out in whole blocks, like every other web turn. Partial text would need an owner filter on the shared SSE stream, which it does not have; adding token streaming is out of scope.

## Not in this PR

- Any link with the owner DM (memory, forwarding, hand-offs, notifications).
- Per-space switches for persona files, memory or tools.
- Learning from edits (paste back what was sent, suggest instruction changes).
- Token streaming.
- Reaching a space from Telegram or iMessage.
