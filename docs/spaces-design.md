# Spaces: design

How spaces are built, and why. What the page does: `docs/web-ui.md`, "Spaces".

## What a space is

A conversation the owner creates and names, beside the main DM: in effect a group whose only member is the owner. Each space is its own session, `space:<id>`, with its own instructions. A turn carries those instructions and the space's own memory (below): no persona files, none of the owner's memory, and no tool but its memory tools. Every space has its own line in the sidebar, with an icon if the owner picked one.

A first space might be "Rewrite": paste a draft, get it back in the owner's voice (`docs/examples/space-rewrite.example.md` is an example; nobody's real instructions ship in the repository).

A space made as a project is the exception to most of this page: it works with tools, and is described under [Projects](#projects). The rest of the page is about a space that is no project.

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
- **Not checked, not shown.** A space's writes are not in the memory ledger and the outside-edit scan skips its folder (a project's is the exception, below), so the nightly check never covers them; the web Memory page shows no private memory. Its conversation is compacted by the runtime, not rolled up with the owner's.

### Trust model

- **The space's folder is the boundary.** What it guards against is the space itself: a space has no shell, only the six memory tools, and those reach nothing outside `private/spaces/<id>/` (exact path, real location checked on every read, list, search and write).
- **The owner's conversation "reads, doesn't write" is a guard against slips, not a security boundary.** That conversation is the owner's own agent with a full shell; nothing stops a script from writing there, and nothing tries to. The memory tools refuse, and the memory-store guard refuses the usual tool and shell spellings, so a stray edit doesn't land by accident.

### Known limitations

- **Link-swap race.** Paths are checked, then opened (`placeOk` and the check right before the rename on write; the real-path check after opening on read). Another process on the machine could swap a folder for a link between the two. That needs a process that can already read the whole machine, so no directory-handle-based operations are used.
- The memory-store guard matches literal paths in tool calls and shell commands; a script that builds the path at run time is not caught (see the trust model).

## Projects

A space made with **Make it a project** (`Space.coordinator`, `src/spaces/store.ts`) is a project: the same key, page, model setting, feed and push as any space, but its conversation is a coordinator that works with tools, as the owner's own conversation does. Everything above this section describes a space that is no project, which is unchanged.

- **Set when the space is made, or never.** `POST /api/v1/spaces` takes `coordinator: true`; no update names it (`SpaceStore.update` and `spaceUpdateSchema` take a title and an icon), and `parseSpace` keeps the mark only when it is exactly `true`. So a space that has had outside text pasted into it cannot be given a shell afterwards, and a project cannot be quietly turned back.
- **One judge.** `isProjectSessionKey` (`src/spaces/project.ts`) reads the store; not a space key, an unknown or deleted space, a mark that is not `true` and a store that cannot be read are all a sandbox. Every place that gives a space more than its six memory tools asks it: the session options and prompt (through `spaceContextFor`, read once when the session is built), Tomo's own tool list (`buildTomoInternalTools`), the external MCP servers (built at session start, and mounted on a live session), the runtime choice, `schedule_create`, and the web channel's attachments. Where two of them could disagree (the store became unreadable between two reads), the smaller answer wins: sandbox options refuse every tool but the six by name (`dontAsk`), and a project's options with a sandbox's tool list simply have fewer tools.
- **Claude only.** `chooseRuntime` refuses a provider model for a project, and its model menu lists none. The OpenCode request for any space key stays the sandbox's.

| | A space | A project | The owner's conversation | A group (default policy) |
|---|---|---|---|---|
| Built-in tools (shell, files, web, subagents) | none | all, as the owner's | all | by its policy: sandboxed shell, file tools in the workspace |
| Tomo's tools | the six memory tools | `post`, `schedule_*` (its own jobs), the memory tools, the task tools (its own local tasks) | all | by its policy, never the owner-only ones |
| Messaging tools (`send_message`, `list_sessions`, rename, react, edit, unsend) | no | no | yes | yes, to the owner or an allowlisted group |
| External MCP servers, claude.ai connectors, plugins, skills | no | yes, as the owner's | yes | only the servers its policy names |
| Workspace settings and instruction files (`CLAUDE.md`, `.claude/`) | not loaded | loaded | loaded | not loaded |
| Persona files and the owner's memory in the prompt | no | no: a frame, the owner's instructions for it, its own notes | yes | the group prompt |
| Memory it reads | its own folder | everything the owner's conversation reads; another space's comes fenced as data | everything; a space's fenced, on request | shared memory its policy shows, its own folder |
| Memory it writes | its own folder | its own folder (`memory/private/spaces/<id>/`), in the ledger | everything but the spaces' folders | its own folder under `groups/` |
| Says something unasked | its feed (notices) | its feed: `post`, a scheduled job, a background agent's report | chat or app | its chat |
| Attachments, in and out | none | yes, filed under the project; never private memory | yes | by its policy |
| Runtime | Claude or OpenCode | Claude | Claude or OpenCode | Claude, or OpenCode when enabled for groups |

- **Its prompt** (`buildProjectPrompt`) has three parts, each naming whose words it holds: the harness's frame; the owner's instructions for the project, the only part that is the owner's; and the coordinator's own notes (its `MEMORY.md`), labelled as written by itself, perhaps from pasted text, and never an approval. Every line of the instructions and of the notes is behind the same prefix (`| `), with every kind of line end (CR, CRLF, U+2028, U+2029, U+0085, vertical tab, form feed) made a plain one first, and each block's lead says it runs up to the first line without the prefix. So where a block ends is not a line its text could write or imitate (a fence with a zero-width character in it, look-alike tildes): a forged heading or a forged closing rule is still a line of the notes. The rule on consent is in the frame and again after the notes: only a message the owner sends in the project's conversation is the owner's word. Pasted text and files, tool results, its notes, another project's memory, a task's report and anything passed on from the main conversation are data. A standing rule in the frame names what always needs the owner's own message in the project, for that occasion: spending money, placing an order, sending a message or an email, publishing, deleting what cannot be brought back, changing the owner's accounts or devices. (The owner's standing rules for the main conversation are in the workspace's prompt files, which a project does not load.) No persona files: a project finds its own voice and may keep it in its notes.
- **`post`** writes to the project's own feed and nowhere else (`ProactiveSendService.postToFeed`): the record in its conversation is the delivery, a registered phone is told after it, and a file it names is the page's copy, judged like any file the web chat sends. A post of files alone tells the phone their names. A file the page refuses is named in the tool's answer, so the coordinator knows the owner cannot open it; a post that held nothing else is not made. A project has no tool that names another session, a chat or a group.
- **Schedules.** A project schedules into itself only (`schedule_create` in `src/mcp/cron-tools.ts`), and nobody else schedules into a project: a job's message there would read as said to it. Its jobs are its own to list, pause and remove; the owner's conversation can manage them too, as it can a group's.
- **Memory.** `MemoryAccess.ownSpaceDir`: the owner's paths, reads as the owner's own turn, writes held to its folder by spelled and by real path. Its writes go through the ledgered store under the project's key, so the nightly check judges them as it does a task's (what was kept, and where; not against the owner's words). The nightly outside-edit scan walks a project's folder (no other space's): an edit made around the tools is one `outside` row and one finding in `memory_check_list`, since the row has no text and the notes are what the project's prompt carries. Its notes are not offered to the re-check of old content.
- **Attachments.** The owner's uploads to a project are filed under `web_space_<id>`, so only that project's page can show them. A file in a reply or a post is copied for the page under the project's key and judged first: never `memory/private/` (any space's memory included), Tomo's state or a credential.

### A project's tasks

- **Its own, local, a few.** The coordinator has the task tools (`task_spawn`, `task_status`, `task_message`, …) scoped to its own key: it sees and steers only the tasks it started. It starts local tasks only (`localOnly`, and `SpawnAdmission` refuses a cloud or agent CLI task from any session but the owner's own): those are started from the main conversation. A project holds at most 3 open tasks and never takes the last slot of `subsessions.maxOpen`, which stays the main conversation's. Its tasks run on Claude.
- **A task reports to its coordinator.** `parentKey` is the project's key, so its messages, questions and report are notes for the coordinator, never for the main conversation; its start message says which project it belongs to and that "the main session" is that coordinator. What a task writes is data to the coordinator, as its prompt says.
- **A task reads memory and writes none.** It reads what the coordinator reads (the project's notes are listed with the rest, fenced as any space's), and has no memory tool that writes: what it learned goes in its report, and the coordinator decides what to keep. The task memory guard keeps its shell and file tools off `memory/`, as for every task.
- **The owner still sees every one.** A project's tasks are in the owner's task list with the project's name (web: `?projects=1`, `WebSubsession.parent`; `/s` and `/tasks` in the DM, as `[project] title`), and the owner writes to one, stops it or marks it done from there. `SubsessionService.ownerScopeOf` is the one place that says which tasks the owner's conversation reaches (its own, and a project's by `projectOf`); a write goes in as the project's, so the coordinator sees it, and a Done tells it. A group's task is never among them, and a client that does not ask for projects' tasks is shown none.
- **Deleting a project with tasks is refused.** `DELETE /api/v1/spaces/<id>` answers 409 `space_has_tasks` with `open` and `needsOwner` (tasks not ended; ended ones whose report still asks the owner something), since they would report to nobody. Cancel them or mark them done first. A delete that goes through removes the project's schedules. It also stops the turn the project is in the middle of (`stopTurnsForGood`: the soft stop, then the session's close after 10 s), since that turn has a shell; a sandbox's running turn still ends by itself, as before.

### What a project is trusted with

A project has a shell. Its limits on memory writes, on scheduling and on whom it can message are held by Tomo's own tools; a command it runs can do what a command in the owner's conversation can. Between projects, and between a project and the owner's memory, the separation is a convention the prompt and the tools keep, not a boundary: treat a project as you treat the main conversation. What is narrowed for good is what could not be undone from a slip: it has no messaging tools, and nothing but the owner's own message there counts as a yes.

Groups are where they were: no group, group task or summoned turn has a route into a project, its feed, its memory or its schedules.

## What a space does not have

- Any link with the owner DM (forwarding, hand-offs, notifications). A reply to a message sent from Tomo for iOS is pushed to the phone, naming the space; nothing of it goes to a chat.
- Per-space switches for persona files or more tools.
- Learning from edits (paste back what was sent, suggest instruction changes).
- Token streaming.
- Reaching a space from Telegram or iMessage.
