# Spaces: design

How spaces are built, and why. What the page does: `docs/web-ui.md`, "Spaces".

## What a space is

A conversation the owner creates and names, beside the main DM: in effect a group whose only member is the owner. Each space is its own session, `space:<id>`, with its own instructions. A turn carries those instructions and the space's own memory (below): no persona files, none of the owner's memory, and no tool but its memory tools. Every space has its own line in the sidebar, with an icon if the owner picked one.

A first space might be "Rewrite": paste a draft, get it back in the owner's voice (`docs/examples/space-rewrite.example.md` is an example; nobody's real instructions ship in the repository).

A space has no link to the main DM (no forwarding, no hand-offs). A space reads and writes only its own memory; the owner's conversation can read that memory when asked, and nothing else moves between them.

## How it follows groups

| | Groups | Spaces |
|---|---|---|
| Key | `<channel>:<chatId>`, `isGroupSessionKey` | `space:<id>` (`src/sessions/keys.ts`: `isSpaceSessionKey`, `sessionKind` → `"space"`, excluded from `parseRawSessionKey` so it never becomes a private reply target) |
| Session flow | `InboundDispatcher.enqueueMessage` → `router.resolve` → `TurnRunner` → runtime | the same; the web message names the space (`router.ts` `isAllowed` / `resolve`, `inbound-dispatcher.ts`) |
| Runtime | Claude, or OpenCode with `runtimes.opencode.groups` | Claude or OpenCode on a listed model: owner-only, so `chooseRuntime` (`runtime/select.ts`) treats it like the owner's DM |
| Model | its policy's `model`, or the owner's `/model` in the group; read-only in the web | its own `sessionModelOverrides` entry, else the default it follows; a new space has none. The owner switches it from the space's menu or the Study's Model page (`POST /api/v1/models`, the shared `switchSessionModel`; `model: null` follows the default again). The web may switch it because nobody but the owner is in a space (`WebChannel.maySwitchModel`); a group or a sub-session is still refused |
| Transcript, registry | `_sessions.json` entry, `transcriptFileStem(key)` | the same, nothing new |
| Title, list | `chatTitle` on the registry entry, set from inbound | `data/spaces/spaces.json` (id, title, icon: a line icon's name (`SPACE_ICON_NAMES`) or one RGI emoji, `isSpaceIcon`; one this version does not know is kept and shown as the default; `archivedAt` once deleted; a `pinned` from before is ignored and not written back), since a space exists before its first message; the daemon alone writes it, under `file-lock.ts`; the web process reads it for the catalog |
| Instructions | (none) | `data/spaces/<id>/INSTRUCTIONS.md`, written by the daemon |
| Prompt | `buildSystemPrompt` with the shared variant | `buildSessionPrompt` (`agent/session-prompt.ts`) takes the space's instructions as its static prompt, as sub-sessions take theirs; `# SESSION` and `# RUNTIME` stay |
| Tools | per group policy | its six memory tools only (`SPACE_MEMORY_TOOL_NAMES`): `tools: []`, `tomo-internal` with those tools alone and `allowedTools` naming them, no external MCP, plugins, skills or CLAUDE.md (`sdk-options.ts`); on OpenCode `builtinTools: []` and those tools (`opencode-wiring.ts`) |
| Memory | its folder under `groups/` | `memory/private/spaces/<id>/` (below) |
| Compaction | LCM | the runtime's own, as sub-sessions (`usesLcmCompact` false): LCM nudges call tools a space does not have |
| Web list | session picker (`data.ts` `catalog()`, `sidebar.tsx` `SessionPicker`), read-only | not in the picker: the sidebar's Spaces section lists each one (`spaces.tsx`), one click to its conversation (`WebSession.kind` `"space"`, `icon`); the command palette finds it too |
| Web writes | refused | owner only: `api/chat.ts` and `WebChannel.receiveOne` accept the owner's DM or a space |
| Delivery | not live in the web; read back from the transcript | as the owner's web turns: block by block to the request (`WebChannel.deliver`, the receipt carries the space's session id); the request journal records the space, so an interrupted request is shown and told only there; a reply to a message from Tomo for iOS is also pushed to the phone with the space's session id, with no chat fallback |
| Notices (no model call) | to the owner's private chat, naming the group, never the group | to the space's own feed alone: `OwnerNotices.ownerNoticeTarget` (a failure kept out of a turn) and `noticeAbout` (the forced compaction's notices) record it in the space's transcript as `[proactive] <text>` on channel `app`, as a notice routed to the app is in the owner's; the `transcript` event makes the page read the space again, and a reload reads the same record. A registered phone gets a push (`Doorbell.pushAlone`); a notice that cannot be recorded goes once (no retry) to the owner's private chat instead, worded for it: the space named by its title (`OwnerNotices.spaceName`, its id when it has none), not "this space", and no `/rewind`. A space's forced-compaction notices offer no `/new` or `tomo lcm` command; the OpenCode context-record notice stays with the owner and names the space. The notices about the daemon (start, stores, config, MCP servers, the SDK's hook and settings warnings) go to the owner as for every session |
| Instructions change | (none) | the conversation goes on. A space's prompt is sent with `snapshot: false` (`sdk-options.ts`): every session it starts, a resume after a restart or a compaction included, sends the prompt as the files are then, not the SDK's record of the first. Saving writes the file and retires the live session at its next idle boundary (`LiveSessionManager.retirePrompt`, never mid-turn); the next turn resumes the conversation on the new prompt. A session still being built when they are saved is discarded and built again (the key's generation). A message already queued runs on the instructions it was queued under; one received after the save, on the new ones. Any byte of the prompt that changes (instructions, the space's MEMORY.md, the model) misses the prompt cache once; the same bytes hit it |
| Delete | (none) | a mark: `archivedAt` on the space's entry in `spaces.json`, one write (`SpaceStore.remove`). It leaves every list (sidebar, picker, command palette), the router and every route refuse it, and its live session is retired at its next idle boundary, so a turn under way finishes and its reply lands where the space's always did. Nothing moves: instructions, transcript, SDK conversation (its registry link stays active, so it never expires) and memory stay where they are. Only its model and effort entries in `config.json` are removed (`forgetSessionSettings`). The id is never handed out again |

## Security

- **Owner only.** Writes behind the owner gate; spaces are listed only to the signed-in browser. No group, sub-session or chat channel has a route into a space.
- **Its memory tools only.** A turn cannot read files, run commands, read the owner's memory or send anything, whatever the pasted text says. Defence in depth: `buildTomoInternalTools` returns only the space's memory tools for a space key, OpenCode keeps only those names, and the external MCP list is empty even if the options were changed.
- **Where the data lives.** `data/` is closed to sandboxed groups like the rest of Tomo's state. An unsandboxed group's shell can read `~/.tomo/data`, spaces included, exactly as it can read the DM transcripts there. A space's data is no less exposed than the rest of `data/`: this is not a protection.
- **No per-token deltas on the shared stream.** Replies go out in whole blocks, like every other web turn. Partial text would need an owner filter on the shared SSE stream, which it does not have.

## A space's memory

- **Where.** `memory/private/spaces/<id>/`: a `MEMORY.md` and any topic files. Under `private/`, so the private-memory guard and the group sandbox keep groups, summoned turns, guests and a group's sub-sessions out, as for the rest of private memory; backups and the kept old versions (`data/memory-history`) cover it like any memory file.
- **The space.** Its prompt carries its own `MEMORY.md` (at most `SPACE_MEMORY_CORE_KB`, 8 KB; the tools refuse to grow it past that) as it was when the conversation began. Its tools are `memory_list`, `memory_read`, `memory_search`, `memory_write`, `memory_str_replace` and `memory_append`, with `MemoryAccess.spaceDir`: every path is relative to its folder and resolved inside it (`MemoryStore.resolve`), listing and search walk from its folder (never from `memory/`) and keep only files whose real path is inside it, compared exactly (no case folding), and the answers name paths as the space gave them. No move or delete. Topic files need a description; its `MEMORY.md` does not.
- **The owner's conversation: nothing unasked.** The memory files list, the change notes, the memory status, the weekly `said` scan and every other walk of memory skip `private/spaces/` without reading it (`collectMemoryFiles`, `isListedMemoryPath`), so the prompt, the tool schemas and each turn are the same with or without space memory (tests: `workspace.test.ts`, `space-memory.test.ts`). It reads on request: `memory_read` with the path, `memory_list` with the folder, `memory_search` with `include_spaces` (the one parameter this adds to the owner's tools; `include_journal` is unchanged). It writes none of it: the memory tools refuse (`SPACE_MEMORY_WRITE_REFUSAL`), and the memory-store guard refuses a direct write or removal there in every `storeGuard` mode.
- **Not checked, not shown.** A space's writes are not in the memory ledger and the outside-edit scan skips the folder, so the nightly check never covers them; the web Memory page shows no private memory. Its conversation is compacted by the runtime, not rolled up with the owner's.

### Trust model

- **The space's folder is the boundary.** What it guards against is the space itself: a space has no shell, only the six memory tools, and those reach nothing outside `private/spaces/<id>/` (exact path, real location checked on every read, list, search and write).
- **The owner's conversation "reads, doesn't write" is a guard against slips, not a security boundary.** That conversation is the owner's own agent with a full shell; nothing stops a script from writing there, and nothing tries to. The memory tools refuse, and the memory-store guard refuses the usual tool and shell spellings, so a stray edit doesn't land by accident.

### Known limitations

- **Link-swap race.** Paths are checked, then opened (`placeOk` and the check right before the rename on write; the real-path check after opening on read). Another process on the machine could swap a folder for a link between the two. That needs a process that can already read the whole machine, so no directory-handle-based operations are used.
- The memory-store guard matches literal paths in tool calls and shell commands; a script that builds the path at run time is not caught (see the trust model).

## What a space does not have

- Any link with the owner DM (forwarding, hand-offs, notifications). A reply to a message sent from Tomo for iOS is pushed to the phone, naming the space; nothing of it goes to a chat.
- Per-space switches for persona files or more tools.
- Learning from edits (paste back what was sent, suggest instruction changes).
- Token streaming.
- Reaching a space from Telegram or iMessage.
