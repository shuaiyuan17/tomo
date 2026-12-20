# Permissions and privacy

Tomo runs the Claude Agent SDK with permissions bypassed, so in your own DM the model can do most of what your user account can. The controls on this page narrow that where it matters: group chats, subagents, and passwords. For the overall trust model and how to report a vulnerability, see [SECURITY.md](../SECURITY.md).

- [Who counts as you](#who-counts-as-you)
- [Private memory and group turns](#private-memory-and-group-turns)
- [Group policies (`groupPolicies`)](#group-policies-grouppolicies)
- [Per-group sandbox settings](#per-group-sandbox-settings)
- [Permission requests from groups](#permission-requests-from-groups)
- [Full access for a group (`groupFullAccess`)](#full-access-for-a-group-groupfullaccess)
- [Credential broker](#credential-broker)
- [Per-agent permission scoping (`agentProfiles`)](#per-agent-permission-scoping-agentprofiles)
- [Agent CLI tasks](#agent-cli-tasks)

## Who counts as you

Only your own handles reach your conversation; everyone else gets no reply ([Channels](channels.md#one-owner-one-conversation)). On iMessage that holds only for messages sent over iMessage, which Apple ties to an account. A text message (SMS) or RCS message carries a sender number the network does not check, so anyone can send one that claims to be from you: Tomo ignores such a message sent to it directly, and in a group it reads one as from an unknown member, never from you (it cannot `/summon` or approve a request). If Tomo cannot read from the Messages database how a message arrived, it tries that message again, and tells you if it gives up.

## Private memory and group turns

Memory lives in `~/.tomo/workspace/memory/`. Files under `memory/private/` (including private people records in `memory/private/people/`) are **DM-only**. They are stripped from the index a group session sees, and a `PreToolUse` guard blocks them from `Read`/`Grep`/`Glob` and from `MEDIA:` attachments for any turn a group is steering — a group session for its whole life, and your own DM session for the duration of a `/summon`.

Memory is shared by default: `MEMORY.md` and the topic files outside `memory/private/` are visible to group chats (in their prompt, or by reading them), and the Study shows them. What should stay between you and Tomo goes under `memory/private/`; the prompt lists what counts (health, money, home address and routine, relationships and family matters, other people's personal details, work that isn't public, anything you asked to keep to yourselves), and when Tomo creates a file outside `private/` or adds a line to `MEMORY.md`, the tool's reply reminds it that group chats can read it. `private/MEMORY.md` is loaded only into your own private conversation.

The memory tools follow the same bar: on a turn a group is steering they don't read, list, search or write anything under `memory/private/` (a path that leads there through a link included), and they don't change `MEMORY.md`. Such a turn writes only in its own group's folder, `memory/groups/<chat>/` (named in the group session's prompt and in each summoned message's reminder), and neither the memory tools nor the file tools read another group's folder there; a batch that mixes several chats writes nothing. The sandboxed shell is held to the same: its profile closes `memory/private/` and every group's folder but the turn's own to reads, and all of `memory/` to writes (an `unsandboxed` group's shell is not held to any of it). Direct file writes to memory Markdown are refused on every session unless `memory.storeGuard` says otherwise ([Configuration](configuration.md#memory-writes)), and on such a turn whatever it says.

**Only summon a group you trust.** Nobody but you can `/summon`. While a group is in, its tool calls are still judged by that group's policy, but it runs in your own session: the conversation so far is in context and members can ask about it, and when work a group's turn left in the background is done, your session reads the report, on a turn that counts as yours.

While a group is part of your DM session (a `/summon` is active, or a group's request was handed to it), that session also runs on a **shared prompt**: the same system prompt without `private/MEMORY.md`, without `memory/private/` in the memory files list, without the `MEMORY.md` lines that link into `memory/private/` and without private people records. Tomo reloads the session with that prompt before the group's turn runs, and goes back to the full prompt on your first private turn after the summon ends. Each reload restarts the session's process and costs one uncached read of the conversation. If the session cannot be reloaded because background work is running in it, your own turns carry on as they are, and a group's turn waits up to five minutes and is then answered with a fixed "busy" line (you get a notice); background work is never stopped for it. Rollups of the DM session are deferred while a group is summoned in. What a summon does not hide is unchanged: the conversation history of your DM session is in context, and group members can ask about it.

**Bash on group turns runs in a macOS sandbox.** Every command is run through a `sandbox-exec` profile, so a path assembled inside `python3 -c` fails with `EPERM` at the kernel instead of slipping past a filter over command text. The profile is deny-by-default:

- System directories are read-only; the workspace and the group's own temp folder are read-write; nothing else is reachable — not your home directory, not Tomo's config file, logs or state, not the login keychains or `~/.ssh`.
- `memory/private/` and the workspace's `secrets/` stay denied, as do writes to `home/` and `.claude/`.
- Under `memory/groups/` only the turn's own group folder can be read (on a summoned turn, the summoning group's; with several chats in one turn, none). A folder another group gets later is covered too: the rule is "everything there but this one", not a list.
- What is loaded into your own sessions from the workspace cannot be written (nor by the file tools): `CLAUDE.md` and `AGENTS.md` at its root (and their `.local` variants), the prompt files `SOUL.md`, `AGENT.md`, `IDENTITY.md` and `CONTINUITY.md`, and `.mcp.json`, whose servers are started outside the sandbox. Where one of them is a link, what it leads to is closed as well. Change those from your own chat. What such a file names itself (an `@import`, a script a server runs) is not covered: keep that out of the workspace.
- No folder named `.claude` can be made or written, anywhere, nor what the workspace's own one links to: a skill in one is found when a file beside it is read, and the commands in it are run outside the sandbox. The cost: `git clone` of a repository that has a `.claude/` folder stops at the checkout. It works without that folder: `git clone --no-checkout <url> x && cd x && git restore --staged . && git restore -- . ':(exclude,glob)**/.claude/**'`. Nor can the workspace's own `.git` (a repository in a folder can): git that runs outside the sandbox runs what it names. For the same reason worktree tools and isolated subagents are not available on these turns. A link that leads to a closed place, such as a `memory/` you keep elsewhere, cannot be removed or replaced.
- No new symbolic links: `ln -s`, `symlink()` from any language, and renaming an existing link all fail. A link would let a background command swap a file the file tools had just checked for one that points into `memory/private/`. The cost: tools that create links do not work in a group shell (`npm install`'s `node_modules/.bin`, `python -m venv`, checking out a repository that contains links).
- `/tmp` and your own temp folder are closed to a group's own chat and its tasks: what other conversations' background commands print is kept there, and so is whatever a program of yours left. Each group has one folder instead, inside your temp folder, for the output of its own commands and as `$TMPDIR`. `mktemp`, git, npm, Python and Node use it by themselves; a command that names `/tmp` fails with `EPERM` (macOS's own `diff <(…) <(…)` and `ed` still make their temp files there, and can do no more than that). macOS clears the folder like the rest of your temp folder. If you list a temp directory in `files.read` or `files.write`, what is in it is open to the group, but for the command output.
- Outbound network works, but connections to localhost and to local Unix sockets do not (services on this machine run outside the sandbox).
- The shell gets only an allowlist of environment variables (PATH, HOME, locale and the like), never the credentials the daemon may carry. It starts without your shell start-up files (`zsh -f`), and git there ignores `~/.gitconfig`.
- The profile is passed inline on the command line, never written to a file — a file would be one more thing the sandboxed shell could edit.

The same path policy applies to `Read`/`Write`/`Edit`/`Grep`/`Glob` and to `MEDIA:` attachments on those turns, including the attachments in a group's final reply.

Configured Claude Code subscription directories are private on group and summoned turns, including when a group has access to a parent directory. Only the owner should sign in to these accounts. Enabling several profiles (experimental) assigns each Tomo conversation to one account; with the separate failover flag the same conversation can move to another account.

**Commands in a skill are not run** on those sessions (`` !`…` ``, which the CLI runs itself, outside the sandbox, with the call's arguments pasted in). The skill's text still works.

**`CLAUDE.md` files are not loaded** in a group's session, its tasks, or your DM session while a group is summoned in, the one at the workspace's root included. A group can write such a file, and the files it imports (`@path`) are read without a tool call. A group with full access loads them as you do. What Tomo should know in a group goes in its workspace prompt files or memory.

**Claude Code's messages between sessions are off** on every Tomo session, your own included. Claude Code can list the other Claude sessions on the machine and message them, and a message it receives starts a turn. Tomo does not use this: each session refuses messages from other sessions (`crossSessionInbound: "refuse"`), `ListAgents` is not offered, and `SendMessage` reaches only a subagent the same session started (that is how an interrupted subagent is resumed): it takes only that subagent's id (never a name, which could lead Claude Code to another session of that name).

**Tomo's own state is closed the same way.** `~/.tomo/data/` (session transcripts, the inbox, the usage ledger, the cron store, the memory write record with the text of every memory change, private ones included, the nightly memory check's findings, which quote them, its re-check state and the snapshot of memory file versions it compares against, and the sessions directory when it is relocated) holds every conversation, your DMs included. On group turns the file tools and `MEDIA:` attachments are refused there and the shell profile denies reads and writes under it. A group gets what it needs from that state through Tomo's tools, never by reading the files.

**The nightly memory check's findings reach only you.** With `memory.verify.act` on ([Configuration](configuration.md#the-nightly-memory-check)) their text is handed to Tomo in one place only: the answer of `memory_check_list`, a tool that exists only on your DM session and answers only your own turn on the full prompt (not a summoned group's turn, a mixed one, or yours while a group is summoned in or the session is still on the shared prompt after one); any other turn gets one fixed refusal, before anything is read. `memory_check_resolve`, which closes them, is gated the same way and says nothing about whether an id exists. The daily memory pass's nudge, the weekly health line and the note for urgent findings carry only counts and fixed text, so nothing of a finding is in the log (every nudge is logged) or in the pending notes kept in `~/.tomo/data/tomo.db`. The two tools' own calls are withheld wherever tool calls are observed: the daemon log, `tomo watch`, the activity log and the web UI see the tool, the id and the outcome, never the answer or a note. A group session, a group's nudge and a sub-session never get them. The same holds for the findings of the nightly re-check of old content, which go into the same list; the files it re-reads go only to the check's own isolated session, like the changes, and the log gets counts.

**The web's Memory page shows where the loop has been, never what it said.** Only your own signed-in browser sees it, and only for files outside `private/`. A file gets the lines changed in the last 7 days (their numbers in the text the page already shows, when, and the kind of turn: your conversation, the daily or weekly tidy-up, a group, a task, an edit outside the tools; never which group or task) and the findings still to be handled (the lens, pass or hold, status, when, and the lines they point at when those are still in the file). The page's totals count public files only. A finding's reason, evidence and resolution, the lines a change removed, and anything under `private/` never reach the web process's answers: it reads the loop's tables only through `src/memory/public-marks.ts`, which hands back numbers and fixed labels (`tests/memory-ledger-privacy.test.ts`, `tests/memory-public-marks.test.ts`).

> [!WARNING]
> **If the sandbox cannot be set up, the Bash tool is withheld for the turn rather than run unsandboxed.** That covers a host without `sandbox-exec` (anything but macOS), a private directory whose real location cannot be established, and a workspace `.claude/settings.json` or enabled plugin that carries a `PreToolUse` hook. Such a hook can rewrite a tool's input after Tomo's own guard has answered, so a barred turn gets no shell rather than one whose sandbox a hook might have removed. If you want a shell on group turns, keep `PreToolUse` hooks out of the workspace settings.

## Group policies (`groupPolicies`)

What one group may do, in one place (set it here, or in the web UI under Study → [Groups](web-ui.md)): a preset, single settings, or a preset with single settings over it. A group you don't name keeps the limits above.

```json
{
  "groupPolicies": {
    "telegram:-1001234567890": {
      "preset": "work",
      "files": { "write": ["~/Projects/garden"], "read": ["~/Documents/seeds"], "deny": ["~/Projects/garden/keys"] }
    },
    "imessage:any;+;<group-chat-guid>": { "shell": "off", "outside": "refuse" }
  }
}
```

| Setting | Values | Without it |
|---|---|---|
| `files.read`, `files.write` | directories to read; to read and write | none beyond the workspace and the group's own temp folder |
| `files.deny` | directories closed even inside a listed one | none |
| `shell` | `"off"`, `"sandboxed"`, `"unsandboxed"` | `"sandboxed"` |
| `localhost` | the group may connect to services on this machine, from the sandboxed shell and with web fetches (it cannot run one itself) | `false` |
| `apps` | the shell may open apps, run AppleScript and capture the screen | `false` |
| `mcpServers` | the MCP servers the group may use, each by its name; see [below](#mcp-servers-in-groups) | none (all, with `shell: "unsandboxed"`) |
| `privateMemory` | `"blocked"`: no file tool, shell command, prompt or memory tool of the group reaches it. **An MCP server you open in `mcpServers` is not covered**; `"not-loaded"`: left out of the prompt and refused by the tools, but something else you allowed could read it; `"open"` | `"blocked"` |
| `outside` | a request for something the policy does not cover: `"ask"` you, or `"refuse"` it without asking | `"ask"` |
| `subsessions` | the group's own chat may start background tasks (sub-sessions) and manage its own; each task gets the group's limits, never more. See [below](#background-tasks-in-a-group-subsessions) | `false` (preset `owner` has them) |
| `tomoTools.deny` | Tomo's own tools turned off for the group, by name (`["send_message", "task_spawn"]`); see [below](#tomos-own-tools-and-file-writes-tomotools-filewrite) | none |
| `fileWrite` | `false`: the file tools may not write or edit, and the sandboxed shell writes only its temp folder | `true` |
| `memory.visible`, `memory.core` | the shared memory folders the group sees, and whether `MEMORY.md` is one of them; see [below](#shared-memory-memory) | all of memory, `MEMORY.md` included |
| `budget.dailyUsd` | what the group may spend in a day, in US dollars; see [below](#spending-budget-model) | no limit |
| `model` | the model the group runs on, a Claude alias or id | Tomo's `model` |

> [!WARNING]
> **`privateMemory: "blocked"` does not hold an MCP server you open to the group.** A server runs outside the sandbox with your access, and nothing else in the policy holds it either: one that can read files can read private memory for the group, and one that reads mail or controls the screen does that for it too. Opening a weather server to a blocked group is fine, so Tomo does not refuse the two together; what a server can do is yours to judge.

| Preset | Same as | shell | localhost, apps | privateMemory |
|---|---|---|---|---|
| `sandboxed` | no setting at all | sandboxed | off | blocked |
| `work` | `sandboxed`, for a group that works in directories you list in `files.write`; refused without one | sandboxed | off | blocked |
| `unsandboxed` | `groupSandbox` with `unsandboxed: true` | unsandboxed | on | not-loaded |
| `owner` | `groupFullAccess` | unsandboxed | on | open |
| `qa` | `sandboxed` for a group that only asks and gets answers: `shell: "off"`, `outside: "refuse"`, `fileWrite: false`, and Tomo's tools that act beyond the chat turned off (a message to another chat, an edit, unsend or reaction, which can name a message in any chat, a schedule made or removed, a to-do, a memory or people write, a task) | off | off | blocked |

`owner` stands alone: no other setting can go with it but `budget` and `model`, and no other setting reaches `"open"`.

### MCP servers in groups

A group has **none** of your MCP servers until you list them for it:

```json
{ "groupPolicies": { "telegram:-1001234567890": { "mcpServers": ["weather"] } } }
```

- **Names**: as in [`mcpServers`](configuration.md#external-mcp-servers) of `config.json`. A server of a plugin is `plugin:<plugin>:<server>`, one in the workspace's `.mcp.json` goes by its name there, and a claude.ai connector is `claude.ai <Name>` (`claude.ai Gmail`). There is no name for all of them. A name nothing has opens nothing.
- **What it covers**: every tool and resource of a server, for the group's own chat, for its turns while it is summoned into your DM, and for subagents, also after the turn that started them. A turn several groups have a part in may use what each of them may. A group's task has no MCP server at all, and OpenCode sessions have none either. Tomo's own tools are not a server in this sense; each has its own limits in a group.
- **Groups with full trust keep them all**: `unsandboxed` and `owner`, `groupFullAccess`, and `unsandboxed` in the older settings.
- **In its own chat** a group's session is started without the servers it does not have, so the model does not see them either. While summoned, the model sees all those your DM has (their tools and what each says about itself); a call is refused. If you open one plugin's server, the other plugins' can be seen too, not used. **claude.ai connectors** are never loaded in a group's own chat: opening one counts while the group is summoned.
- **When it counts**: a server you close is refused from the next call. One you open can be used from the group's next message, or after a restart when a plugin or `.mcp.json` brings it.
- `mcpAllowedTools` has nothing to do with it: it only saves a question, and a tool not on it still runs.

Before this setting, groups had every server. If that takes some away from a group of yours, you get one private message with the groups, the servers and how to open one.

### Background tasks in a group (`subsessions`)

```json
{ "groupPolicies": { "telegram:-1001234567890": { "preset": "unsandboxed", "subsessions": true } } }
```

The group's own chat gets the sub-session tools (`task_spawn`, `task_status`, `task_message`, `task_cancel`, `task_compact`, `task_done`, `task_needs_owner`), as a group on preset `owner` has them: a task started there belongs to the group, its messages and its report go back to that group, and the group sees and steers only its own tasks (not yours, not another group's). Off by default; preset `owner` has them already and takes no `subsessions` beside it.

What a task started there may do:

- **The group's own limits, never more.** Its file tools, its shell and its attachments are judged by the group's policy, as the group's own turns are: an `unsandboxed` group's task has an unsandboxed shell and reaches every folder; a `sandboxed` or `work` group's task keeps that sandbox, its folders and its denies. It never has an MCP server or a claude.ai connector (no task has), and it is never the owner's equal.
- **Private memory as far as the group has it, never further.** A task's prompt is the sub-session prompt, which holds no memory at all; the memory tools refuse `memory/private/` and private people records to it; its attachments are filtered. With `privateMemory: "not-loaded"` (preset `unsandboxed`), that is all: like the group itself, its unsandboxed shell could still read the files, so do not turn this on for a group you would not trust with that shell. With `"blocked"`, its sandbox keeps them out too.
- **Local only.** A cloud task (`backend: "managed"`) is billed to your API key and its repository work uses your token, and an agent CLI task runs outside every guard here: both stay yours (and a preset `owner` group's), whatever this says.
- **Group members' words are theirs.** No message in a group counts as your own words: `task_spawn` refuses a `quote` there, and the task is told its brief may carry what members of the group asked. What the group passes on to its task with `task_message` is a note, never your yes or your answer to a question the task asked you, unless it attaches a message you wrote in the group yourself, from your own account: only those count as your words there, as in your own chat.
- **One turn, one group.** A turn another group has a part in (a delegate, a mixed batch) cannot use the tools.
- **Your slots stay yours.** Such a group has at most 2 tasks open at once, and never takes the last of `subsessions.maxOpen`.
- **Seen from the group only.** Its tasks are not in your own task list, the web Tasks panel or `/s`; you see and steer them by asking Tomo in the group. Turning the switch off does not stop them: they go on to their report.

**When it counts.** Turned on, the tools are there from the group's next message (its conversation is resumed with the new tool list). Turned off, every call is refused from the next one, and the group's tasks already running go on to their report with the stricter limits below.

### Tomo's own tools and file writes (`tomoTools`, `fileWrite`)

```json
{ "groupPolicies": { "telegram:-1001234567890": { "tomoTools": { "deny": ["send_message", "task_spawn"] }, "fileWrite": false } } }
```

A tool in `tomoTools.deny` is left out of the group's tool list, so the model does not see it, and a call to it is refused anyway (a turn several chats share, a conversation resumed from before the change). The names are those of Tomo's own `tomo-internal` tools; a name that is not one of them is refused by the check, so a typo cannot leave a tool on. Preset `qa` turns off a fixed set (above); `tomoTools.deny` beside it replaces that set, and `"deny": []` turns them all back on.

`fileWrite: false` refuses Write, Edit and NotebookEdit everywhere, and leaves the sandboxed shell only the group's temp folder to write. It cannot go with a `files.write` directory or an unsandboxed shell. Both settings apply from the group's next message (its conversation is resumed with the new tool list).

### Shared memory (`memory`)

```json
{ "groupPolicies": { "telegram:-1001234567890": { "memory": { "visible": ["work/", "projects/garden/"], "core": false } } } }
```

`memory.visible` lists folders under `memory/`, written relative to it; the group sees those and its own folder under `memory/groups/`, nothing else of shared memory. `memory.core: false` takes `MEMORY.md` away too. What is not visible is left out of the memory index in the prompt, refused by the memory tools, the file tools and the sandboxed shell (the sandbox denies it to reads), and people records are hidden. Private memory and other groups' folders cannot be named: they have their own rules. A limit here cannot go with an unsandboxed shell or `localhost`, which would read around it. A group that has one is not summoned: `/summon` says so, since your session's prompt holds all of memory, and a summon from before the limit ends at the group's next message, which goes to its own chat's session.

### Spending (`budget`, `model`)

```json
{ "groupPolicies": { "telegram:-1001234567890": { "budget": { "dailyUsd": 2 }, "model": "sonnet" } } }
```

`budget.dailyUsd` caps what the group's own chat and the background tasks it started spend in a day, from midnight to midnight in your time zone (the person record's, or the machine's). Spend is the usage ledger's estimate at list price, as the Cost page shows it (the page lists each group's spend, today and over the period, beside its budget). Once over, the next message gets one fixed short line ("This chat has used up today's allowance. I'll be back tomorrow.") and you get one private notice; every other message that day is recorded and left unanswered, and nothing is said twice, a restart included. A turn already running finishes, and so do background tasks already started (their reports still come back); a scheduled job of the group is skipped until the next day. A summoned group's turns run in your own conversation and count as yours, not the group's. If the ledger cannot be read, the day counts as spent.

`model` is the model the group runs on unless someone sets one in it with `/model`; `/status` and `/model` show it. An idle conversation picks a change up at its next message. Both settings go with any preset, `owner` too, and are not access: the web page saves them without asking.

**Settings that make each other untrue are refused**, with the two named and what to change:

| Refused | Because |
|---|---|
| `privateMemory: "blocked"` with `shell: "unsandboxed"`, `apps` or `localhost` | each is a way to read it |
| `apps` with a sandboxed shell | what the shell opens runs outside the sandbox, so nothing would hold the shell. `apps` therefore comes with `"unsandboxed"` only |
| `shell: "unsandboxed"` with `apps` or `localhost` off, or with any `files` list or `mcpServers` | that shell does all of it whatever the setting says. A deny is not enforced on it |
| `files.deny` with `localhost` | a service on this machine can read a denied directory for the group |
| `localhost` or `apps` with `shell: "off"` | nothing would use them |
| `files.deny` over a whole `files.read` / `files.write` directory | the list would open nothing |
| `files.deny` over Tomo's memory | the prompt and the memory tools carry it, not files. Keep it under `memory/private/` |
| `files.deny` over Tomo's prompt files or `.claude/` in the workspace | they are loaded into every conversation |
| `files.deny` through a symbolic link | the group might be able to remove the link, and the deny with it. Name the real path |
| `fileWrite: false` with a `files.write` directory or an unsandboxed shell | the directory could not be written; that shell writes anything |
| `memory.visible` or `memory.core: false` with an unsandboxed shell or `localhost` | each reads all of memory |

**Directories that cannot be listed.** Judged by where the path really leads (links followed, case ignored), when the config is read and again on every call, so a link changed later opens nothing:

- The home directory itself or anything above it, and Tomo's own files.
- To write: the folders on the way to a closed place through links, and anywhere files are run from later outside the sandbox. That is every hidden file or folder directly in your home directory (`~/.zshrc`, `~/.config`, `~/.gitconfig`), `~/Library` (but not iCloud Drive and other synced folders), `~/bin`, `~/go/bin`, the system's and Homebrew's directories, and what Tomo itself runs: its own install and every path `config.json` names for a plugin, an MCP server, an agent CLI, the continuity script or a channel's program, with the rest of its package (a directory given to an MCP server counts as well, since it may be the program). Where such a file in your home is a link, every folder on its way counts: with `~/.zshrc` linked into `~/dotfiles`, that folder cannot be listed. Tomo looks for such links four folders deep in your hidden folders, but not in caches and package stores (`~/.cache`, `~/.npm`, `~/.nvm`, `~/.cargo` and the like). A program that `config.json` names without a path (`node`, `uv`) is not looked up, nor are links inside a program's own folder. Reading a command line for paths is a best effort: write program paths plainly. A directory that contains one of these counts too. Where such a place lies inside the workspace (a server's script, a folder a skill is linked to), a group with a policy cannot write it.
- Closed for good, also inside a directory you list: private memory, the workspace's `secrets/` and `shelf/`, Tomo's config, state and logs, the keychains, `~/.ssh`, and sign-ins: `gh` (`~/.config/gh`), git (`~/.git-credentials`, `~/.config/git/credentials`), `~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.aws`, `~/.azure`, `~/.config/gcloud`, `~/.kube`, `~/.docker/config.json`, `~/.gnupg`, and the Claude and Codex folders (`~/.claude`, `~/.codex`), which also hold whole conversations.

**`gh` and `git push` do not work from a sandboxed group**, and there is no switch for them. A command that can use a sign-in can also read it and send it elsewhere, and `gh`'s reaches every repository you have. Let the group commit, and push from your own chat. One sign-in is not covered: a token written into a repository's own `.git/config` (a remote like `https://user:token@…`) is a file in a directory you listed.

**When it counts.** An edit applies from the group's next tool call, without a restart (an MCP server you open: see above); a command already running keeps what it started with. Preset `owner`, added or removed, waits for a restart, as `groupFullAccess` does. If the file cannot be used, whichever of its group settings is wrong, every group keeps what was in force and you get a message saying what is wrong (when a group next uses a tool). At a start, Tomo refuses to run with a mistake in what is written, as with any invalid setting. If only the disk has changed since (a directory is now a link to somewhere it may not be, or a link is broken), it starts and tells you: a `files.read` or `files.write` directory is left out, and a group whose `files.deny` can't be held has no shell and no file access until that is put right and Tomo restarted.

**With the older settings.** `groupSandbox`, `groupShellAllowlist` and `groupFullAccess` still work. One group may not be named both here and in one of them: whichever won, the other would go on saying something untrue, so it is refused. Move a group over by deleting it there (the web UI does both in one write and says first what changes). A revoke closes the directory at once, also while the file cannot be read; in that case it tells you the file was not changed, and you take the directory out there. An Always allow is written to `groupPolicies` for a group named here, and to `groupSandbox` for any other. A group on preset `owner` cannot hold one (nothing to add to), so on a turn another chat has a part in, only Allow once works.

**A group's tasks and turns several chats share** get none of a group's directories, localhost or unsandboxed shell, and keep every one of its limits (`shell: "off"`, `files.deny`). The one exception is a task of a group with [`subsessions`](#background-tasks-in-a-group-subsessions) on, which gets the group's own limits while the switch stays on. When either of two groups has a policy, neither may start a turn in the other's chat (`send_message` in delegate mode is refused, direct mode works).

**What a policy does not cover:**

- **An MCP server you open**, as said above: `apps`, `localhost` and `files`, denies included, do not hold it either.
- **Code a group edits** in a repository runs with your access when you run it later, git hooks included. So does a script your start-up files or a scheduled job call from a directory you list: Tomo cannot see those.
- **Web fetches** with `localhost` off are judged by the address before they start. On OpenCode, whose fetch follows redirects, the group fetches with `curl` in the sandboxed shell instead.
- **What the conversation does after a summoned group's turn.** A command or background agent started on such a turn goes on after it ends, and keeps that turn's limits: a command its sandbox, an agent the group's policy for as long as it can run, also when you resume it, when it starts agents of its own, and after a restart. Tomo's own tools stop answering such an agent once the turn is over. A group cannot message an agent that you or another group had a part in starting, and its agents cannot write into the conversation, only report at their end. An agent of yours keeps your reach while a group has the turn, but Tomo's own tools answer it as the group meanwhile. But when one of them finishes, Tomo reads its report in your own conversation, and that turn counts as yours. An agent that was started before Tomo kept track of this (or whose record is lost) has the limits of a turn nobody can be named for, if your conversation has had a group in it since.
- **Temp directories, for a summoned group.** In its own chat a group has a temp folder of its own. Summoned into your DM, it works in your session and shares `/tmp` and your temp folder with it, and whatever other programs and conversations left there.
- **What you don't name.** A deny list misses private files in places you forgot. Listing the few directories a group needs is safer than listing a large one with denies.
- **`npm install`** and other tools that create symbolic links still fail in a group's shell (see above).

## Per-group sandbox settings

The older way, still read. Per group, `groupSandbox.groups["<session key>"]` can add `extraRead` / `extraWrite` directories (absolute or `~/` paths), or set `unsandboxed: true` for a group you fully trust:

```json
{
  "groupSandbox": {
    "groups": {
      "telegram:-1001234567890": { "extraRead": ["~/Projects/shared"], "extraWrite": ["~/Projects/shared/out"] },
      "imessage:any;+;<group-chat-guid>": { "unsandboxed": true }
    }
  }
}
```

An `unsandboxed` group's Bash runs as it does in your DM, including while it is summoned into your DM session, and its file tools keep only the private-memory guards. **That is full trust**: that shell can read any file you can. The older `groupShellAllowlist` (a list of session keys) is still read and means `unsandboxed: true` for each key not listed in `groupSandbox`.

An edit to either setting in `config.json` applies from the group's next tool call, without a restart. While the file is unreadable or one of them (or `groupPolicies`) is not valid, what was in force stays, and the log says so. Other settings, `groupFullAccess` included, still need a restart.

## Group chats on OpenCode

With [`runtimes.opencode.groups`](configuration.md#group-chats-on-opencode-groups) on, a group chat, or a group summoned into your DM session, can run on the optional OpenCode runtime. What holds there:

- **The same guards decide.** Every tool call is translated into the calls the guards above know and put to the same list, in the same order, private-memory guard last; a call the translation does not know is refused. Tools Tomo cannot judge (`execute`, subagents, `question`, skills) are never offered and are refused by name. A refusal means the tool did not run.
- **The same sandbox.** A group's shell command is rewritten to the `sandbox-exec` profile above and run in a pinned POSIX shell, in the workspace only (`workdir` elsewhere is refused). On a system without `sandbox-exec`, a group's shell is refused.
- **Your DM's shared prompt** on a summoned turn, chosen for each model call: no reload, and your own next turn is back on the full prompt.
- **No instruction files.** An `AGENTS.md` that OpenCode loads after a read is left out of every model call of a group's turn (and of a summoned turn): a file could be swapped between OpenCode's load and the model call.
- **Stricter than Claude in one place:** a group's file tools stay inside the workspace on OpenCode (`/etc/hosts` or a folder granted elsewhere is refused), where on Claude they reach any path the guards allow.

Accepted, and how it compares with Claude:

- **A command's background children outlive its turn.** A child started with `&` (or `nohup`) keeps running after the shell call returns, as with Claude's Bash. It stays inside the same sandbox, and since a group's shell cannot create links it cannot swap one in under the file tools. Stopping a turn kills the command it is running.
- **OpenCode keeps each shell command's raw output** in files under `~/.tomo/data/opencode/`, before Tomo redacts credentials from what the model is sent. That is Tomo's own data folder: a group's tools and shell cannot read it.
- **Rules keyed on tool names are not finished for OpenCode.** A few guards still match Claude's tool names; the tests found no OpenCode tool that gets past one, and moving them onto the translated calls is a follow-up.

Known gaps (the same on Claude unless said):

- A link into `memory/private/` made **outside** a group's sandbox (by you, an `unsandboxed` group or another process), in a folder a group may write, can still be raced: the group's shell cannot create or move a link, but it can swap the folder that holds one. No such link is in a normal workspace.
- Other groups' file sizes and times (not contents) are visible to a group's shell; the workspace and its `tmp/` are shared by all groups.
- Subagents stay off on OpenCode: the translation cannot tell a subagent's call from the session's own, which some guards need.
- Context: an instruction file your own turn loaded can drop out of your conversation after an overflow on a summoned turn (until the conversation is reopened), and when the provider does not report its window an overflow recovery that only has carried instruction files left to drop can fail the turn.

## Permission requests from groups

A group turn that needs a path outside its sandbox can ask with `request_permission` (path, read or write, a reason). **You get it in full privately**: the path and the agent's reason, in your own Telegram or iMessage chat, and on a card in the web UI. The group (a summoned group too) gets one line: the kind of thing that waits for you, such as "Reading a file or folder", and a short code. It never shows a path, title, reason or text of the request. There are three answers:

- **Allow once** — for the one turn that delivers your answer. If the turn cannot start within five minutes of approval, the grant expires. It reaches only the main agent's file tools (Read, Write, Edit, Grep, Glob) in that turn: never the shell (a process it starts could outlive the turn) and not subagents.
- **Always allow** — added to that group's directories in `config.json` (`files` in its `groupPolicies` entry, or `extraRead` / `extraWrite` in `groupSandbox`), with a backup. Shell access needs this.
- **Deny**.

Answer with your app's **Reply**, on the message in your private chat or on the line in the group, and one word: `ok` / `可` / `允许` / `yes` (allow once), `always` / `永久` (always allow), `no` / `不` / `拒绝` (deny); `1`, `2`, `3` also work. The first answer counts and closes the other message too. A receipt given in the group holds only the code; the one in your private chat says what was allowed. Only a real reply counts (Telegram's reply, iMessage's inline reply), matched by channel, chat, message id and the original text supplied by the provider. Tomo sends prompts and receipts as plain text and blocks editing and unsending prompts. When checking a reply it normalizes Unicode (NFC), line endings, whitespace and control characters; the actual path and tool arguments never change. A mismatch in another member's quote is logged only. An owner approval with a changed or unverifiable parent, or an edit observed directly from the provider, closes the request. For iMessage the Mac also checks the quoted row's edit date in chat.db; an unknown edit status cannot grant access. Providers may not report every external edit; the web card always uses the original request, not a copy from chat. The same word not sent as a reply to the request, and any reply by someone other than you, counts for nothing and is handled as an ordinary message. A group has at most three open requests (one per path), and one left unanswered for 5 minutes is denied. If neither message got an id a reply can be matched to (an iMessage send without the bridge returns none), it waits on the web card only. If you cannot be reached privately (no private chat on a running channel, or the send failed), the group's line says the details are on the web and you can answer there; when the web card is not available either, nothing is posted anywhere and the request is denied. Paths no group may reach (private memory, another group's memory folder, `secrets/`, Tomo's own files, keychains, `~/.ssh`) are refused without asking.

Each Always allow gets a grant id (`G-XXXXXX`, shown in the confirmation and stored with it in `config.json`); send `revoke G-XXXXXX` in your private chat, or use the web endpoint `POST /api/v1/permissions/revoke`, to take it back. A revoke applies from the next tool call; a background command already running keeps the access it started with. Every request, answer and revocation is logged to `~/.tomo/data/permissions/group-requests.jsonl`; requests still open when Tomo stops are recorded as denied (restart) on the next start, and their groups are told.

### Calls a group turn may not make by itself

Some tool calls are refused on a group turn because they act as you, not because they would show the group something private. These are put to you the same way, in full only in your private chat and on the web card, instead of being refused. They are judged by the group the turn belongs to, also when that turn runs in your private session (a summoned group, or something a group handed over):

| Call | When | Allowed, it runs as |
|---|---|---|
| `task_spawn` | a summoned group's turn (on your DM session) | your own turn: the task is yours, and its report comes to your private conversation |
| `memory_write`, `memory_str_replace`, `memory_append`, `memory_move`, `memory_delete` outside the group's own `memory/groups/<group>/` folder | a group's turn, or a summoned group's | that one write, with the group's other limits kept |

Your private message says what the call does, the call itself, and how to answer. Allowed, a task runs as yours (a local task can read private memory), while a memory change keeps the group's other limits. If the whole does not fit one message (4,000 characters), it quotes the call's start and ends it with "(truncated, full text on the web)"; your real reply still allows it, and the web card shows it whole. A call too long to show whole (over 24 KB) is not put to you; the agent is told to shorten it. A held spawn drops `quote`: a group's turn has no words of yours to quote. Reply `ok` / `可` to let it run once, or `no` / `不` to refuse; "always" counts as once, since a call is never saved as a standing permission. The agent is told the result when it has run. Same rules as above: only your real reply to that message, or the web card. A request still open when Tomo restarts is dropped; nothing runs. If Tomo restarts while an allowed call is running, the agent is told it may or may not have been done.

These stay refused, without asking. They would bring private things into a group, or let a group widen its own reach:

- `memory/private/`, private people records, recall of your DM history, `task_status`, `task_cancel` and `task_message` (their answers show your tasks), `request_credential`. The claude.ai connectors are not loaded in a group's own chat (they are there while a group is summoned into your DM).
- `MEMORY.md` (it is in every conversation's prompt), `~/.tomo/config.json` and the sandbox config, `.claude/` settings and hooks, and the Bash sandbox itself.

A turn that mixes several chats (a batch spanning two groups, or you and a group) cannot be asked about in one group, so its refusals stand.

## Full access for a group (`groupFullAccess`)

`groupFullAccess` lists groups that get **the same access as your own DM, private memory included**:

```json
{ "groupFullAccess": ["telegram:-1001234567890"] }
```

It is meant for an instance that keeps nothing private (a work assistant), or for a group whose members you trust with everything you keep. Nothing is listed by default.

A listed group's turns are handled as yours. This applies to its own chat, and to the group when it is summoned into your DM.

- **No guards.** Nothing is sandboxed. The shell, the file tools and the memory tools reach everything they reach in your DM: `memory/private/`, `data/`, other groups' memory folders, `MEMORY.md`. Attachments are not filtered.
- **No permission requests.** No request is ever posted, because nothing is held back.
- **Link cards in the web UI.** Its links get cards there, as yours do: the web process fetches the page (or the song, or the map) from your machine, so whoever posts a link learns your address and roughly when you opened the conversation. Every other group's links stay plain links in the web UI and are never fetched, since anyone in a group can post one ([Local web chat](web-ui.md#conversations)).
- **Your tools.** The sub-session tools (`task_spawn`, `task_status`, `task_message`, `task_cancel`, `task_compact` …) work in the group's chat, where the tasks started there belong to the group and report back to it. (A group without full access can have these alone, with [`subsessions`](#background-tasks-in-a-group-subsessions).) Cloud and agent-CLI tasks start too, where they are on. Also available there: Tomo's home and the claude.ai connectors. Summoned into your DM, the group uses your tasks, schedules, todos and private people records, the way your own turns do; in its own chat, schedules and todos are the group's, as each chat's are.
- **Your prompt.** The group's own session is built with the DM prompt, private memory included, plus the group's own block (title, participants). Summoned into your DM, it gets the same prompt your own turns get while a summon is on: the shared one. The tools still reach everything.
- **Your own chat stays yours.** Notes meant for you alone, and your web steering, still wait for a turn of your own.

What does not change:

- Slash commands from anyone but you are still ignored. That rule is about who you are, not about access.
- `request_credential` stays in your own DM. The value is typed as the next message in the chat the request came from, which in a group would be the group.

Only the group's own turns get this. These turns get the ordinary group limits:

- a turn that mixes several chats;
- a turn another group started in the listed group's chat.

Another group cannot delegate a turn into a listed group: `send_message` in delegate mode is refused, though direct mode works. Your own DM can delegate there.

Taking a group off the list (and restarting) puts it back under the usual group rules from its next turn: its prompt is rebuilt without private memory (a listed group's prompt is never recorded in its conversation, so a resume cannot bring it back), and its agent CLI tasks stop. What its conversation already saw stays in that conversation; send `/new` in the group to start it fresh.

`groupFullAccess` is a separate list. A group that is only `unsandboxed`, or in the older `groupShellAllowlist`, is unchanged by it.

## Credential broker

`{ "credentialBroker": { "enabled": true } }` (default `false`) keeps a password you send on request away from the model. The agent calls `request_credential`, and you are asked **where your message came from**:

- **iMessage**: your next message in that private chat is the value. It stays in Messages, so delete it there.
- **Telegram**: your next message in your private chat with the bot is the value, and Tomo deletes it from the chat (if Telegram refuses, you are told to delete it yourself).
- **Web UI**: a password card opens above the composer. What you type goes to its own endpoint, never into the chat, the request journal or the transcript.

A scheduled job, a heartbeat or a group turn cannot ask. The value goes in the login keychain (service `tomo-credential-broker`, account = the name), and the agent uses it in Bash only inside a command substitution, `"$(security find-generic-password -s tomo-credential-broker -a <name> -w)"`, so the command text never holds it. Known values are masked in every tool's output (a global `PostToolUse` hook) and in logs. While a request is open, your messages on the other chat channel are dropped (one of them may be the value) and you are told; the web chat keeps working.

> [!IMPORTANT]
> This prevents accidents. It does not stop a model trying to get the value: see [SECURITY.md](../SECURITY.md#credential-broker-what-it-does-not-stop).

## Per-agent permission scoping (`agentProfiles`)

Every session runs the Claude Agent SDK in `bypassPermissions` mode, and the SDK propagates that mode into subagents — so a subagent Tomo dispatches inherits your whole machine. `AgentDefinition` scopes **tools** and has no notion of a **path**, which means `tools: Read, Grep, Glob, Bash` on an agent described as "read-only reviewer" is a full shell.

`agentProfiles` fences that in, keyed by the agent type name (the `.claude/agents/<name>.md` filename). Enforcement is a `PreToolUse` hook, which the SDK consults *before* `canUseTool` and which a `bypassPermissions` session cannot skip.

```json
{
  "agentProfiles": {
    "ios-reviewer": {
      "writeRoots": [
        "~/.tomo/workspace/tmp",
        "/tmp",
        "/private/tmp",
        "$TMPDIR",
        "~/Library/Developer/Xcode/DerivedData",
        "~/Library/Developer/CoreSimulator",
        "~/Library/Caches"
      ],
      "denyPaths": [
        "~/Library/LaunchAgents",
        "/Applications",
        "~/.claude",
        "~/.tomo/workspace/memory",
        "~/.tomo/workspace/.claude",
        "~/Developer/bloom",
        "~/Developer/wayfound"
      ],
      "denyReadPaths": [
        "~/.ssh",
        "~/.tomo/config.json",
        "~/.tomo/workspace/memory/private"
      ],
      "bash": "readonly"
    },
    "ios-implementer": {
      "writeRoots": [
        "~/.tomo/workspace/tmp",
        "/tmp",
        "/private/tmp",
        "$TMPDIR",
        "~/Library/Developer/Xcode/DerivedData",
        "~/Library/Developer/CoreSimulator",
        "~/Library/Caches"
      ],
      "denyPaths": [
        "~/Library/LaunchAgents",
        "/Applications",
        "~/.claude",
        "~/.tomo/workspace/memory",
        "~/.tomo/workspace/.claude"
      ],
      "denyReadPaths": [
        "~/.ssh",
        "~/.tomo/config.json",
        "~/.tomo/workspace/memory/private"
      ],
      "bash": "worktree"
    }
  }
}
```

The two profiles differ in exactly two places, and both differences are the point. The reviewer cannot write the shared checkouts under `~/Developer` — but it can and must **read** them, which is why they sit on `denyPaths` and not `denyReadPaths`. The implementer has to write in one of them, so they are off its list entirely, and its Bash mode is `worktree` rather than `readonly`.

Both list `/tmp` **and** `/private/tmp` because `/tmp` is a symlink to the second on macOS, and both list `$TMPDIR` because `xcodebuild` and `simctl` write there constantly. Both fence `~/.tomo/workspace/memory` and `~/.tomo/workspace/.claude`, which is what makes `rm -rf memory` and `git clean -fdx` refusals rather than restore-from-backup — see "relative paths" below.

| Field | Meaning |
|-------|---------|
| `writeRoots` | Absolute roots the agent may write into. Empty (or omitted) means it may write nowhere — unless `bash` is `full`, which switches `writeRoots` off entirely. |
| `denyPaths` | A **write** fence: paths the agent may not write to, by file tool, write verb, or redirection. **Reads are unaffected.** Beats `writeRoots`, and a destructive verb aimed at an *ancestor* of one is denied too, because `rm -rf <parent>` takes the protected path with it. |
| `denyReadPaths` | The **secrets** list: paths the agent may not *name at all*, by any tool including `Read`/`Grep`/`Glob`. Strictly stronger than `denyPaths`; a path here needs no entry there. |
| `bash` | `none` \| `readonly` \| `worktree` \| `full`. Defaults to `none`. |

**Why two deny lists.** A reviewer's whole job is to read the checkouts it must never modify. One combined list forces you to choose between "the reviewer cannot review bloom" and "the reviewer can `rm -rf` bloom". `denyPaths` fences the write; `denyReadPaths` is kept for the short list of paths where *reading* is itself the harm.

### Bash modes

- **`none`** — the Bash tool is denied outright.
- **`readonly`** — a write must **name its destination**, and that destination must be inside `writeRoots`. So `touch /tmp/marker`, `mkdir -p /tmp/dd`, `cp /tmp/a /tmp/b` and `rm -rf /tmp/scratch` are allowed when `/tmp` is a writeRoot, while `rm -rf x`, `rm -rf *` and `mkdir build` are refused — nothing in the daemon can say where those land. `cp /tmp/a /Applications/x` is refused on the target. A `>`/`>>` redirection onto an *absolute* target outside `writeRoots` is refused the same way.

  The commands this recognises as writes: `rm`, `rmdir`, `mv`, `cp`, `tee`, `dd`, `chmod`, `chown`, `ln`, `mkdir`, `touch`, `truncate`, `install`, `unlink`, `shred`, `ditto`, `chflags`, `brew`, `launchctl`, `wget`, `sed -i`, `perl -i`, `find … -delete`, `rsync … --delete`, `curl -o|-O|--output`, `xattr -w|-d`, `git push|commit|checkout|reset|rebase|stash|clean|merge|apply`, `git worktree remove|prune`, `git config --global|--system`, `gh pr merge|close`, `npm install|publish|ci`, `defaults write`, `simctl delete|erase|shutdown|boot`, `xcodebuild clean`, `swift package reset|clean`.

  Command substitution, backticks and pipes are **allowed** — see the note below. `kill`/`killall`/`pkill` are **not** denied: a signal is not a filesystem write, and clearing a wedged simulator is routine reviewer work.
- **`worktree`** — `readonly` minus the must-name-it clause. An *absolute* path token on a write command must still land inside `writeRoots`, but a relative one is not judged, so `rm -rf build/Old` and `mkdir -p Sources/New` work inside the agent's own worktree.

  Both modes refuse a write verb pointed at a `denyPaths` entry, whatever the mode's own rule says — so `git worktree prune`, `git worktree remove ~/Developer/bloom/wt` and `git -C ~/Developer/bloom commit` are all refused for the reviewer profile above, while `git -C ~/Developer/bloom worktree list` and `git -C ~/Developer/bloom log` are not.
- **`full`** — only `denyPaths` and `denyReadPaths` apply, to Bash *and* to `Write`/`Edit`/`MultiEdit`/`NotebookEdit`.

`git reset --hard` (and `--merge`) and `git clean -fdx` get one extra rule, because they destroy the tree under the cwd while naming neither a path nor a `*`: both are treated as targeting the workspace directory for the deny check. That also refuses `git -C /some/worktree clean -fdx`, which is a real false positive and the conservative direction — guessing from a token scan which `-C`-shaped flag actually repointed the command is wrong in the direction that costs the tree.

### Relative paths, and what `worktree` mode does not fence

The daemon is never told where a subagent's worktree is — the Agent tool's `isolation: "worktree"` does not report the path back — so a relative token is a path whose destination is unknowable here. It is therefore **never judged on the allow side**: `mkdir -p Sources/New`, `rm -rf build/Old` and `git commit -m msg` all pass, which is what makes the mode usable at all. On the **deny side** a relative write target *is* resolved, against the workspace directory, because that is the cwd a subagent inherits when it has no worktree of its own — so `rm -rf memory`, `rm -rf *`, `rm -rf .` and `git clean -fdx` are refused when the workspace's own trees are on `denyPaths`. The consequence to be clear about: **a `worktree`-mode agent is fenced from the workspace, not from its own worktree.** It can destroy its own working copy, by design, and no rule here can tell it apart from the work it was sent to do.

### Path expansion and defaults

Paths are expanded at config load: `~`, `~/x`, `$VAR` and `${VAR}`. What happens to one that does not come out absolute depends on which list it is in, and the asymmetry is deliberate — a dropped `writeRoot` only *narrows* the agent, while a dropped deny entry *widens* it:

- a bad **`writeRoots`** entry is dropped with a `log.warn`. This is also what keeps an unset `$TMPDIR` (absent under a bare `launchctl load`) from bricking the daemon.
- a bad **`denyPaths`/`denyReadPaths`** entry is dropped with a `configIssues` entry, which **refuses daemon startup**.

An agent type with **no profile is unconstrained**. That is the deliberate v1 default: the real tool surface of `general-purpose`, `Explore` and ad-hoc delegations is not known yet, and failing closed would break all of them on the first turn. Instead the daemon logs one `warn` per session per unprofiled agent type, and logs *every* subagent Bash call at `info` with the agent type and the first 120 characters of the command. Read those logs before tightening the default.

### This is policy, not a sandbox

> [!WARNING]
> The checks run inside the Tomo daemon; the thing they constrain is a CLI child process, which is the wrong side of a trust boundary for real isolation. `readonly` deliberately permits `$(…)`, backticks and pipes, because a reviewer's normal working command is `git log $(git merge-base main HEAD)` and refusing substitution refuses the reviewer. A redirection inside a quoted sub-shell (`sh -c 'cat x > /etc/passwd'`) is invisible for the same reason — telling it apart from `awk '$1 > 5' f` means writing a shell parser. The verb list above is a *list*: it is long, it is still incomplete, and every entry is a command someone noticed. An agent that wants out gets out. What this closes is the *accident* — an agent that was told to review a PR deciding to delete a shared checkout, or to write into `/Applications` — which is the failure mode that actually happens.

## Agent CLI tasks

A sub-session with `backend: "acp"` ([configuration](configuration.md#agent-cli-tasks-other-vendors-subscriptions-over-acp)) runs in another vendor's agent CLI (today, Codex or Antigravity). None of the controls above apply to it: it is not a Claude session, so the memory guard, group privacy rules, `agentProfiles` and the Bash sandbox never see what it does. What limits it is the CLI's own sandbox, pinned by Tomo, and these rules. The points about reads, writes, `.git` and the network describe Codex with its built-in `workspace-write` pin (Antigravity is below); for any other agent you configure, they are whatever that agent's own sandbox does with the `sessionOptions` you pin, which Tomo does not check:

- **Your tasks only.** It starts only from your own conversation and only with `acp.enabled`; by convention only when you ask for that agent (Tomo doesn't check your words for it).
- **It can read more than its directory.** Codex's `workspace-write` sandbox limits writes, not reads: the CLI can read any file your user account can, including `~/.tomo` (your private memory among it). Treat it as you would a coding agent you run in your own terminal.
- **Where it can write:** its working directory (`cwd`), plus `/tmp` and `$TMPDIR`, which Codex's sandbox leaves writable. Nowhere else. A `cwd` can't be one of Tomo's task scratch directories (they are deleted with their tasks).
- **No commits.** `.git` is read-only inside the sandbox, even in its own directory: a task leaves its changes in the working tree, and you (or Tomo) commit them.
- **No network** from its shell, in that mode.
- **Nothing outside the sandbox.** A request to step outside it is refused; Tomo approves only calls to its own `task_*` tools.
- **The brief leaves this machine.** It goes to that vendor, under your account with them, as does every later message. Both get the secret check cloud tasks get, but don't put anything private in a brief you wouldn't send that vendor.

**Read-only tasks** (`read_only` at `task_spawn`) can't write to `cwd`: Codex is pinned to its `read-only` mode instead, which limits writes, not what it can read.

**Antigravity** is always read-only and is held tighter ([how](configuration.md#agent-cli-tasks-other-vendors-subscriptions-over-acp)):

- It reads the task's `cwd`, a worktree's main `.git` (so the history of every branch there, and the repository's git config), system directories, and the tool caches its sandbox opens (`~/.cache`, `~/Library/Caches`, `~/.npm`, `~/.gitconfig` and the like). Not the rest of your home, `~/.ssh` or `~/.tomo`.
- It can't write to `cwd` (checked at every start). Its sandbox leaves open temporary and cache directories (`/tmp`, `$TMPDIR`, `~/.cache`, `~/Library/Caches`), a few small ones (`~/memory`, `~/.npm/_logs`, Go's telemetry folder) and the CLI's own scratch folders for the task. Tomo can't close these, and other programs keep things they run in the caches (a Playwright browser, for one): a branch written to mislead the agent could, through it, change a file there that you run later. Review code from people you don't trust some other way.
- Its shell has no network. Its web search tool still works, without asking: it runs at Google, where the conversation already is.
- What it reads in `cwd` goes to Google. Unless you turned it off, Google may use it to improve its products: turn off **Enable Telemetry** in your Antigravity account before you point it at a private repository.

