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

Each path (prompt, tools, shell, attachments, delivery) and each audience a turn can have is written down and checked in the [audience matrix](audience-matrix.md); what each kind of session does for Stop, `/new`, recovery and the rest is in [session-kind behaviours](session-kind-behaviours.md).

A turn "a group is steering" means a group session for its whole life, and your own DM session while a group is `/summon`ed into it (or a group's request was handed to it).

**What is private.** Memory lives in `~/.tomo/workspace/memory/`.

- `memory/private/` (private people records in `memory/private/people/` included) is **DM-only**: stripped from the index a group sees, and a `PreToolUse` guard blocks it from `Read`/`Grep`/`Glob` and from `MEDIA:` attachments on any turn a group is steering. `private/MEMORY.md` is loaded only into your own private conversation.
- Everything else is shared by default: `MEMORY.md` and topic files outside `memory/private/` are visible to groups (in their prompt or by reading) and shown in the Study. The prompt lists what belongs under `private/` (health, money, home address and routine, relationships and family matters, other people's personal details, work that isn't public, anything you asked to keep between you); when Tomo creates a file outside `private/` or adds a line to `MEMORY.md`, the tool's reply reminds it that groups can read it.
- The memory tools on a group-steered turn do not read, list, search or write under `memory/private/` (a path reaching it through a link included) and do not change `MEMORY.md`. Such a turn writes only in its own group's folder, `memory/groups/<chat>/` (named in the group prompt and in each summoned message's reminder); neither memory nor file tools read another group's folder; a batch mixing several chats writes nothing.
- Tomo's chat actions on a group-steered turn stay in that group's chat: `react_to_message`, `edit_message`, `unsend_message` and `rename_group_chat` act only there, and `list_sessions` names no other group (with several chats in one turn, none). `send_message`'s `reply_to` works in that group's chat only.
- **`send_message` on a group-steered turn reaches you and your allowlisted groups, nothing else**, in either mode. Not a group that is not on a channel's allowlist now (one Tomo was in once, or was summoned from, included), not a private chat with anyone but you, not a Telegram channel, and not a phone number or email over your iMessage account. Tomo would be writing to whoever a member names: on iMessage from your own account, so a member could have it impersonate you; on Telegram from Tomo's bot, which still speaks for you there. Either way, spam in your name. A message from one of your groups to another stays possible: both are chats you let in, and relaying between them is a thing a group may ask for. The refusal reads the same whatever was named, so it does not tell the group which chats exist. The same limit holds on every turn counted as a group's here: one several chats share or nobody can be named for, the group's scheduled jobs (a group can schedule only into its own chat, and a job a summoned group schedules goes into the group's chat too), its background turns, a request it handed to another conversation, and a turn another group started in its chat. A group's tasks have no `send_message` at all. An `unsandboxed` group is held to it too: that setting is about its shell, not about whom Tomo messages. Its shell, though, can read the channels' sign-ins and send a message itself, so for such a group this limit stops a slip or a request in the chat, not a determined member. Your own turns, and a `groupFullAccess` group's own turns in direct mode, can still message anyone Tomo can reach. While a summoned group's turn is running, a background turn of your own on your session (a scheduled job, say) is judged as the group's too, and cannot message anyone else until that turn ends.
- Direct file writes to memory Markdown are refused on every session unless `memory.storeGuard` says otherwise ([Configuration](configuration.md#memory-writes)), and on a group-steered turn whatever it says.

**Only summon a group you trust.** Only you can `/summon`. A summoned group's tool calls are judged by its policy, but it runs in your session: the conversation so far is in context and members can ask about it, and when work its turn left in the background finishes, your session reads the report on a turn that counts as yours.

**The shared prompt.** While a group is part of your DM session, the session runs on the same system prompt without `private/MEMORY.md`, without `memory/private/` in the memory file list, without the `MEMORY.md` lines that link into `memory/private/`, and without private people records.

- Tomo reloads the session with it before the group's turn and returns to the full prompt on your first private turn after the summon ends. Each reload restarts the session's process and costs one uncached read of the conversation.
- If background work prevents a reload, your own turns carry on; a group's turn waits up to five minutes, then gets a fixed "busy" line (you get a notice). Background work is never stopped for it.
- Rollups of the DM session are deferred while a group is summoned in.
- Not hidden: your DM's conversation history is in context, and members can ask about it.

**Bash on group turns runs in a macOS sandbox.** Every command goes through a `sandbox-exec` profile, so a path assembled inside `python3 -c` fails with `EPERM` at the kernel instead of slipping past a filter over command text (an `unsandboxed` group's shell is held to none of this). Deny by default:

- System directories read-only (but for the automounter's `/home`: an Apple tool that starts LaunchServices, such as `xcodebuild` or `open`, would wait there for an automounter that on some Macs never answers); the workspace and the group's own temp folder read-write; nothing else: not your home, Tomo's config, logs or state, the login keychains or `~/.ssh`.
- `memory/private/` and the workspace's `secrets/` denied; writes to `home/` and `.claude/` denied; all of `memory/` closed to writes.
- Under `memory/groups/` only the turn's own group folder can be read (on a summoned turn the summoning group's; with several chats in one turn, none). The rule is "everything there but this one", so a folder another group gets later is covered.
- What your sessions load from the workspace cannot be written (nor by the file tools): `CLAUDE.md` and `AGENTS.md` at its root (and `.local` variants), `SOUL.md`, `AGENT.md`, `IDENTITY.md`, `CONTINUITY.md`, and `.mcp.json` (whose servers start outside the sandbox). Where one is a link, its target is closed too. `CLAUDE.md` and `AGENTS.md` (and `.local` variants) cannot be written in any folder, since your sessions load one from a subfolder when they read a file there; a group's shell therefore cannot clone or unpack a project that ships one. Nor can a file one of your `CLAUDE.md` files imports with `@path` (in the workspace, a folder of it or a folder above it), there yet or not, transitively, through the memory tools and `upsert_person` too: your sessions read it as instructions. Not looked in: `node_modules`, Python virtual environments and caches (`.venv`, `venv`, `site-packages`, `__pycache__` and the like). A group cannot save a memory file named `CLAUDE.md` or `AGENTS.md` either, and a person called Claude gets a record by another name. A large workspace is looked through in the background, so many folders cost freshness, not tools; past a million folders, a look longer than two minutes, or if your instruction files cannot be read, import more than 2,000 files that are there, or hold more than 20,000 names after an `@` (each could be an import, there or not; a few hundred cloned repositories stay far below), groups get no shell and no file tools until that is fixed, and you are told in your own chat once, with the folders that hold most and what to do. An import you add to a `CLAUDE.md` that is already there counts at once, for the file tools and for every command a group starts after it; a new `CLAUDE.md` in a folder that had none counts within about ten seconds (longer in a very large workspace). A process a group started earlier keeps the sandbox it began with, so an import you add later stays writable by that process until it exits. Change those from your own chat. A script that a server in `.mcp.json` runs is not covered: keep that out of the workspace.
- No folder named `.claude` can be made or written anywhere, nor what the workspace's own links to: a skill in one is found when a file beside it is read, and its commands run outside the sandbox. So `git clone` of a repository with a `.claude/` folder stops at the checkout; without that folder it works: `git clone --no-checkout <url> x && cd x && git restore --staged . && git restore -- . ':(exclude,glob)**/.claude/**'`.
- Nor can the workspace's own `.git` be written (a repository in a folder can): git running outside the sandbox runs what it names. For the same reason worktree tools and isolated subagents are unavailable on these turns.
- A link leading to a closed place (say a `memory/` kept elsewhere) cannot be removed or replaced.
- No new symbolic links (`ln -s`, `symlink()` from any language, renaming a link): a link would let a background command swap a file the file tools just checked for one pointing into `memory/private/`. So tools that create links fail in a group shell (`npm install`'s `node_modules/.bin`, `python -m venv`, checking out a repository containing links).
- `/tmp` and your temp folder are closed to a group's own chat and its tasks (other conversations' background output and your programs' leftovers are there). Each group has one folder inside your temp folder, for its commands' output and as `$TMPDIR`; `mktemp`, git, npm, Python and Node use it by themselves (Apple's own tools too: the sandbox does not let them look up your temp folder, so macOS gives them `$TMPDIR`); a command naming `/tmp` fails with `EPERM` (macOS's own `diff <(…) <(…)` and `ed` still make temp files there and can do no more). macOS clears it like the rest of your temp folder. A temp directory you list in `files.read` or `files.write` is open to the group, except the command output.
- Outbound network works over IPv4; this machine's own addresses (loopback, LAN, tailnet) and local Unix sockets do not (services here run outside the sandbox). IPv6 is closed: macOS's sandbox does not count the IPv4-mapped IPv6 forms of this machine's addresses as local (`::ffff:<LAN address>` on macOS 27, `::ffff:127.0.0.1` too on macOS 26) and can name no other address, so a group's shell reaches a host that has only an IPv6 address not at all, and a dual-stack host over IPv4.
- The Node Tomo runs on stays readable when it is installed in your home directory (nvm, fnm, volta, asdf): that one version's folder, so a group's `node` and `npm` start. Anything else there, including a version manager's shims on `PATH`, is closed like the rest of your home.
- Only an allowlist of environment variables (PATH, HOME, locale and the like), never the daemon's credentials. No start-up files (`zsh -f`); git ignores `~/.gitconfig`.
- The profile is passed inline, never written to a file the shell could edit.
- The Claude CLI running a group's conversation (as any conversation's) gets Tomo's environment without the credential names no conversation inherits: another API key, bearer token or base URL, an inference gateway, and what a Claude session, runner or launcher hands the program it starts (remote-session tokens, account ids). It signs in as your conversations on the default login do: with the Claude login or your API key, unless Tomo's environment holds a token or a cloud-provider switch the CLI follows (`CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK` and the like), which it then uses ([Authentication](configuration.md#authentication)). An `unsandboxed` group's shell sees what that CLI got.

The same path policy applies to `Read`/`Write`/`Edit`/`Grep`/`Glob` and `MEDIA:` attachments on those turns, the attachments of a group's final reply included. An `unsandboxed` group's attachments follow its file tools instead: anything they may read (the Shelf included) can be attached, but not `memory/private/`, Tomo's state, another group's memory folder, or a credential: `secrets/`, the sign-in folders (`~/.ssh`, the keychains, `~/.aws`, `~/.config/gh`, `.netrc`, `.npmrc` and the like), Tomo's logs and the rest of Tomo's home outside the workspace. Nor a file with more than one hard link (it may be another name for one of those), and nothing at all while a sign-in folder cannot be listed. These keep a credential from going out by a slip or one request in the chat; they are no boundary against that group's shell, which can read the files. An attachment dropped from a reply is named to Tomo in a note on its next turn; the rest of the message is still sent.

**Also closed on group-steered turns:**

- Configured Claude Code subscription directories, even when a group has access to a parent directory. Only the owner should sign in to these accounts. (Several profiles: [Configuration](configuration.md#several-claude-code-subscriptions-experimental).)
- **Commands in a skill** (`` !`…` ``, run by the CLI itself outside the sandbox with the call's arguments pasted in) are not run; the skill's text still works.
- **`CLAUDE.md` files are not loaded** in a group's session, its tasks, or your DM while a group is summoned in, the workspace root's included: a group can write one, and its `@path` imports are read without a tool call. A group with full access loads them as you do. Put what Tomo should know in a group in its workspace prompt files or memory.
- **Plugins with hooks are not loaded** in a group's session, its tasks, or your DM while a group is summoned in: a mod in a plugin [can approve a call](https://code.claude.com/docs/en/permissions#precedence-among-rules-hooks-and-mods) that Tomo's guards blocked, and a hook can rewrite one after them. The whole plugin stays out, its skills and MCP servers too. A group with full access loads them as you do.
- **Tomo's own state.** `~/.tomo/data/` holds every conversation, your DMs included: transcripts, the inbox, the usage ledger, the cron store, the memory write record (the text of every memory change, private ones included), the nightly check's findings (which quote them), its re-check state and memory-version snapshot, and the sessions directory when relocated. On group turns the file tools and `MEDIA:` are refused there and the shell profile denies reads and writes. A group gets what it needs through Tomo's tools.
- **Spaces** (`docs/spaces-design.md`) keep their names and instructions in `~/.tomo/data/spaces/` and their conversations with the rest: closed to a sandboxed group like everything there, and readable by an unsandboxed group's shell exactly as your DM transcripts are: the same exposure, not a protection. A space's turn has only its memory tools, held to its own folder `memory/private/spaces/<id>/`, so text pasted into it cannot reach anything else. That folder is private memory: no group reaches it; your own conversation reads it only when asked and never writes it. A space you make as a **project** is different: it works with a shell, files and your connected services, like your own conversation, and should be trusted like it. It has no tool to message a chat or a group, it writes memory only in its own folder, and only what you write in its conversation counts as your approval. The choice is made when the space is created and cannot be changed.

**Claude Code's messages between sessions are off** on every Tomo session, yours included: each refuses messages from other sessions (`crossSessionInbound: "refuse"`), `ListAgents` is not offered, and `SendMessage` reaches only a subagent the same session started (how an interrupted subagent is resumed), by its id only (a name could lead to another session of that name).

**The nightly memory check's findings reach only you** ([Configuration](configuration.md#the-nightly-memory-check)). With `memory.verify.act` on, their text reaches Tomo only in `memory_check_list`'s answer, on your DM session, on your own turn on the full prompt; any other turn gets one fixed refusal before anything is read. `memory_check_resolve` is gated the same way and says nothing about whether an id exists. Nudges, the weekly line and the urgent note carry counts and fixed text only, so nothing of a finding is in the log or the pending notes in `~/.tomo/data/tomo.db`. The tools' calls are withheld from the daemon log, `tomo watch`, the activity log and the web UI (tool, id and outcome only). Group sessions, a group's nudge and sub-sessions never get them. The same holds for re-check findings; files it re-reads go only to the check's isolated session, and the log gets counts.

**The web's Memory page shows where the loop has been, never what it said.** Only your signed-in browser, only files outside `private/`. Per file: lines changed in the last 7 days (line numbers in the text shown, when, and the kind of turn: your conversation, the daily or weekly tidy-up, a group, a task, an outside edit; never which group or task) and findings still to handle (lens, pass or hold, status, when, and the lines they point at if still there). Totals count public files only. A finding's reason, evidence and resolution, lines a change removed, and anything under `private/` never reach the web process: it reads the loop's tables only through `src/memory/public-marks.ts`, which returns numbers and fixed labels (`tests/memory-ledger-privacy.test.ts`, `tests/memory-public-marks.test.ts`).

> [!WARNING]
> **If the sandbox cannot be set up, the Bash tool is withheld for the turn rather than run unsandboxed**: a host without `sandbox-exec` (anything but macOS), a private directory whose real location cannot be established, or a workspace `.claude/settings.json` carrying a `PreToolUse` hook (it could rewrite a tool's input after Tomo's guard answered). For a shell on group turns, keep `PreToolUse` hooks out of the workspace settings.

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
| `localhost` | the group may connect to services on this machine, from the sandboxed shell (over IPv4) and with web fetches (it cannot run one itself). Its shell still cannot connect, on any address of this machine, to the ports of Tomo's web UI and metrics, nor, with `web.externalOrigin`, to the port Tailscale Serve answers that origin on (443 unless the origin names one), so it cannot pair as you. Every other service here stays open to it: that is what the setting is for. Web fetches are not held to those ports | `false` |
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
| `strictDelivery` | `true`: Tomo's reply text is never posted in the group; it speaks there only by calling `send_message`. See [below](#strict-delivery-strictdelivery) | `false` |

> [!WARNING]
> **`privateMemory: "blocked"` does not hold an MCP server you open to the group.** A server runs outside the sandbox with your access, and nothing else in the policy holds it either: one that can read files can read private memory for the group, and one that reads mail or controls the screen does that for it too. Opening a weather server to a blocked group is fine, so Tomo does not refuse the two together; what a server can do is yours to judge.

| Preset | Same as | shell | localhost, apps | privateMemory |
|---|---|---|---|---|
| `sandboxed` | no setting at all | sandboxed | off | blocked |
| `work` | `sandboxed`, for a group that works in directories you list in `files.write`; refused without one | sandboxed | off | blocked |
| `unsandboxed` | `groupSandbox` with `unsandboxed: true` | unsandboxed | on | not-loaded |
| `owner` | `groupFullAccess` | unsandboxed | on | open |
| `qa` | `sandboxed` for a group that only asks and gets answers: `shell: "off"`, `outside: "refuse"`, `fileWrite: false`, and Tomo's tools that act beyond the chat turned off (a message to another chat, a group rename, an edit, unsend or reaction, which can name a message in any chat, a schedule made, re-enabled or removed, a to-do, a memory or people write, a task) | off | off | blocked |

`owner` stands alone: no other setting can go with it but `budget`, `model` and `strictDelivery`, and no other setting reaches `"open"`.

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

An install that comes from a version where groups had your servers gets one private message, once, naming the groups, the servers they no longer have and how to open one.

### Background tasks in a group (`subsessions`)

```json
{ "groupPolicies": { "telegram:-1001234567890": { "preset": "unsandboxed", "subsessions": true } } }
```

The group's own chat gets the sub-session tools (`task_spawn`, `task_status`, `task_transcript`, `task_message`, `task_cancel`, `task_compact`, `task_done`, `task_needs_owner`): a task started there belongs to the group, reports back to it, and the group sees and steers only its own tasks. Off by default; preset `owner` has them already and takes no `subsessions` beside it. Such a task:

- **Has the group's own limits, never more.** File tools, shell and attachments are judged by the group's policy: an `unsandboxed` group's task has an unsandboxed shell and reaches every folder; a `sandboxed` or `work` group's keeps that sandbox, folders and denies. No MCP server or claude.ai connector (no task has); never the owner's equal.
- **Reaches private memory as far as the group does.** The sub-session prompt holds no memory; the memory tools refuse `memory/private/` and private people records; attachments are filtered. With `privateMemory: "not-loaded"` (preset `unsandboxed`) that is all: its unsandboxed shell could still read the files, so do not turn this on for a group you would not trust with that shell. With `"blocked"` its sandbox keeps them out too.
- **Is local only.** Cloud tasks (billed to your API key, repository work with your token) and agent CLI tasks (outside every guard here) stay yours and a preset `owner` group's.
- **Never takes members' words as yours.** `task_spawn` refuses a `quote` there, and the task is told its brief may carry what members asked. A `task_message` from the group answers its task's `task_ask` the way your main conversation answers yours: the task can do no more than the group's own access allows either way. A spend cap or a self-restart is lifted only by your own message to the task.
- **One turn, one group**: a turn another group has a part in (a delegate, a mixed batch) cannot use the tools.
- **Leaves your slots**: at most 2 open per group, never the last of `subsessions.maxOpen`; taking a finished task back to work counts as opening one.
- **Is seen from the group only**: not in your task list, the web Tasks panel or `/s`; ask Tomo in the group.

**When it counts.** On: from the group's next message (its conversation resumes with the new tool list). Off: every call refused from the next one; running tasks go on to their report with the stricter limits below.

### Tomo's own tools and file writes (`tomoTools`, `fileWrite`)

```json
{ "groupPolicies": { "telegram:-1001234567890": { "tomoTools": { "deny": ["send_message", "task_spawn"] }, "fileWrite": false } } }
```

- `tomoTools.deny`: left out of the group's tool list, and a call refused anyway (a turn several chats share, a conversation resumed from before). Names are Tomo's `tomo-internal` tools; an unknown name is refused, so a typo cannot leave a tool on. Beside preset `qa` it replaces that preset's set; `"deny": []` turns them all back on.
- `fileWrite: false`: Write, Edit and NotebookEdit refused everywhere; the sandboxed shell writes only the group's temp folder. Not with a `files.write` directory or an unsandboxed shell.
- Both apply from the group's next message (its conversation resumes with the new tool list).

### Shared memory (`memory`)

```json
{ "groupPolicies": { "telegram:-1001234567890": { "memory": { "visible": ["work/", "projects/garden/"], "core": false } } } }
```

- `memory.visible`: folders under `memory/` (relative to it); the group sees those and its own `memory/groups/` folder, nothing else of shared memory. `memory.core: false` takes `MEMORY.md` away too.
- What is not visible is left out of the prompt's memory index and refused by the memory tools, file tools and sandboxed shell (denied to reads); people records are hidden. Private memory and other groups' folders cannot be named (they have their own rules).
- Not with an unsandboxed shell or `localhost` (they would read around it).
- Such a group cannot be summoned (`/summon` says so: your prompt holds all of memory); a summon from before the limit ends at the group's next message, which goes to its own session.

### Spending (`budget`, `model`)

```json
{ "groupPolicies": { "telegram:-1001234567890": { "budget": { "dailyUsd": 2 }, "model": "sonnet" } } }
```

- `budget.dailyUsd`: caps the group's chat and the background tasks it started per day, midnight to midnight in your time zone (the person record's, or the machine's). Spend is the usage ledger's list-price estimate, as on the Cost page (which lists each group's spend, today and over the period, beside its budget).
  - Once over: the next message gets one fixed line ("This chat has used up today's allowance. I'll be back tomorrow.") and you one private notice; other messages that day are recorded and unanswered; nothing is said twice, a restart included.
  - A running turn finishes, so do started background tasks (reports still come); the group's scheduled jobs are skipped until the next day. A summoned group's turns count as yours. An unreadable ledger counts the day as spent.
- `model`: the group's model unless someone sets one with `/model`; `/status` and `/model` show it; an idle conversation picks a change up at its next message.
- Both go with any preset, `owner` too, and are not access: the web page saves them without asking.

### Strict delivery (`strictDelivery`)

```json
{ "groupPolicies": { "telegram:-1001234567890": { "strictDelivery": true } } }
```

Normally each piece of text Tomo writes in a turn is posted as soon as it is complete, so a working note written between two tool calls lands in the chat and cannot be taken back. With `strictDelivery: true` nothing Tomo writes as reply text is posted in that group: not between tool calls, not at the end of the turn. It speaks there only by calling `send_message` to the group, so every message is one it chose to send.

- Off by default, and per group: other groups and your private chat are not affected. It is not access: it goes with any preset, `owner` too, and takes effect at the group's next message, no restart. A turn already running when you turn it on is not affected (it still posts its text); the setting applies from the next turn. A group named in the older settings (`groupSandbox`, `groupShellAllowlist`, `groupFullAccess`) has to move to `groupPolicies` first.
- It covers every turn on the group's own conversation: a message's turn, its scheduled jobs, a request handed to it from another conversation, and the report after a background agent. A group summoned into your private chat already works this way (Tomo's text goes to you, the group gets `send_message`).
- Such a send is always sent as written (`direct`), whatever `mode` says; `reply_to` threads it onto a message, and a `MEDIA:` or `STICKER:` line in it attaches a file under the same rules as a reply. No spoken (voice) replies in such a group.
- Tomo is told in the group's prompt and again on every message there. A conversation that was already running keeps its recorded prompt, so the per-message line is what tells it until the next `/new`.
- **A reply written and never sent.** When someone addressed Tomo (a mention or reply on Telegram; any message in an iMessage group) and the turn ends with reply text that was left unsaid, Tomo gets one follow-up turn saying the text was not delivered: send it, or answer `NO_REPLY`. Only once. If that turn too ends on unsent text, it is logged and you get a private notice naming the group (at most one per group per 30 minutes; none with `notifyOwnerOnSuppressedErrors: false`). The text itself is never posted for it; the first turn's text is in the group's transcript marked `[not delivered]`. Chatter Tomo only overheard gets no follow-up (a mention that joins such a turn while it runs makes it addressed).
  - Left unsaid means: no `send_message` reached the group during the turn, or Tomo went on working (another tool call) after the last one that did. So "on it, five minutes", more work, then the answer written as plain text is caught; a turn whose last act is the send, with `NO_REPLY` or a word after it, is not. On an OpenCode model tool calls are not seen, so only a turn that sent nothing is caught.
  - Notes a turn wrote before ending on `NO_REPLY` are marked `[not delivered]` in the transcript as well.
- What Tomo's harness says itself still reaches the group: a turn's error message (as in any group; not in a passive one, where you are told instead), the notice that a permission request is waiting, the daily-budget line.
- Not with `send_message` turned off (`tomoTools.deny`, or preset `qa`): the group would hear nothing.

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
| `strictDelivery` with `send_message` in `tomoTools.deny` (preset `qa` has it) | the group hears only what `send_message` sends, so nothing would reach it |

**Directories that cannot be listed.** Judged by where the path really leads (links followed, case ignored), when the config is read and again on every call, so a link changed later opens nothing:

- The home directory itself or anything above it, and Tomo's own files.
- To write: folders on the way to a closed place through links, and anywhere files are later run from outside the sandbox:
  - every hidden file or folder directly in your home (`~/.zshrc`, `~/.config`, `~/.gitconfig`), `~/Library` (not iCloud Drive and other synced folders), `~/bin`, `~/go/bin`, the system's and Homebrew's directories;
  - what Tomo runs: its own install and every path `config.json` names for a plugin, MCP server, agent CLI, the continuity script or a channel's program, with the rest of its package (a directory given to an MCP server counts, since it may be the program);
  - where such a home file is a link, every folder on its way (`~/.zshrc` linked into `~/dotfiles`: that folder). Links are looked for four folders deep in hidden folders, not in caches and package stores (`~/.cache`, `~/.npm`, `~/.nvm`, `~/.cargo` and the like). A program named without a path (`node`, `uv`) is not looked up, nor links inside a program's folder; reading a command line for paths is best effort, so write program paths plainly;
  - a directory containing one of these. Inside the workspace (a server's script, a folder a skill is linked to), a group with a policy cannot write such a place.
- Closed for good, also inside a directory you list: private memory, the workspace's `secrets/` and `shelf/`, the Claude CLI's old cron jobs (`.claude/scheduled_tasks.json` in the workspace), Tomo's config, state and logs, the keychains, `~/.ssh`, and sign-ins: `gh` (`~/.config/gh`), git (`~/.git-credentials`, `~/.config/git/credentials`), `~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.aws`, `~/.azure`, `~/.config/gcloud`, `~/.kube`, `~/.docker/config.json`, `~/.gnupg`, and the Claude and Codex folders (`~/.claude`, `~/.codex`), which also hold whole conversations.

**`gh` and `git push` do not work from a sandboxed group**, and there is no switch for them. A command that can use a sign-in can also read it and send it elsewhere, and `gh`'s reaches every repository you have. Let the group commit, and push from your own chat. One sign-in is not covered: a token written into a repository's own `.git/config` (a remote like `https://user:token@…`) is a file in a directory you listed.

**When it counts.**

- An edit applies from the group's next tool call, no restart (MCP servers: above); a running command keeps what it started with. Preset `owner`, added or removed, waits for a restart, as `groupFullAccess` does.
- A file that cannot be used (any group setting wrong): every group keeps what was in force, and you get a message saying what is wrong when a group next uses a tool.
- At start, a mistake in what is written refuses startup like any invalid setting. If only the disk changed (a directory now a link somewhere it may not be, a broken link), Tomo starts and tells you: that `files.read` / `files.write` directory is left out, and a group whose `files.deny` cannot be held has no shell or file access until fixed and restarted.

**With the older settings.** `groupSandbox`, `groupShellAllowlist` and `groupFullAccess` still work, but one group may not be named both here and there (refused). Move a group by deleting it there (the web UI does both in one write, saying first what changes). A revoke closes the directory at once, even while the file is unreadable (it then says the file was not changed; take the directory out yourself). An Always allow goes to `groupPolicies` for a group named here, else to `groupSandbox`. A preset `owner` group cannot hold one, so on a turn another chat has a part in only Allow once works.

**A group's tasks and turns several chats share** get none of a group's directories, localhost or unsandboxed shell, and keep every one of its limits (`shell: "off"`, `files.deny`). The one exception is a task of a group with [`subsessions`](#background-tasks-in-a-group-subsessions) on, which gets the group's own limits while the switch stays on. When either of two groups has a policy, neither may start a turn in the other's chat (`send_message` in delegate mode is refused, direct mode works).

**What a policy does not cover:**

- **An MCP server you open**, as said above: `apps`, `localhost` and `files`, denies included, do not hold it either.
- **Code a group edits** in a repository runs with your access when you run it later, git hooks included. So does a script your start-up files or a scheduled job call from a directory you list: Tomo cannot see those.
- **Web fetches** with `localhost` off are judged by the address before they start. On OpenCode, whose fetch follows redirects, the group fetches with `curl` in the sandboxed shell instead.
- **What the conversation does after a summoned group's turn.** A command or background agent started on it outlives the turn with that turn's limits: a command its sandbox, an agent the group's policy for as long as it runs (also when resumed, when it starts agents, after a restart); Tomo's own tools stop answering it after the turn. A group cannot message an agent you or another group had a part in starting; its agents cannot write into the conversation, only report at their end. Your agent keeps your reach while a group has the turn, but Tomo's tools answer it as the group meanwhile. When any of them finishes, Tomo reads its report on a turn that counts as yours. An agent whose record is missing has the limits of a turn nobody can be named for, if your conversation has had a group in it since.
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

An `unsandboxed` group's Bash runs as it does in your DM, including while it is summoned into your DM session, and its file tools keep only the private-memory guards. **That is full trust**: that shell can read any file you can. Tomo's own tools are not widened by it: `send_message` still reaches only you and your allowlisted groups ([above](#private-memory-and-group-turns)), though that shell could send a message with a sign-in it reads. The older `groupShellAllowlist` (a list of session keys) is still read and means `unsandboxed: true` for each key not listed in `groupSandbox`.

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
- **A few guards still match Claude's tool names** rather than the translated calls; no OpenCode tool known to the tests gets past one.

Known gaps (the same on Claude unless said):

- A link into `memory/private/` made **outside** a group's sandbox (by you, an `unsandboxed` group or another process), in a folder a group may write, can still be raced: the group's shell cannot create or move a link, but it can swap the folder that holds one. No such link is in a normal workspace.
- Other groups' file sizes and times (not contents) are visible to a group's shell; the workspace and its `tmp/` are shared by all groups.
- Subagents stay off on OpenCode: the translation cannot tell a subagent's call from the session's own, which some guards need.
- Context: an instruction file your own turn loaded can drop out of your conversation after an overflow on a summoned turn (until the conversation is reopened), and when the provider does not report its window an overflow recovery that only has carried instruction files left to drop can fail the turn.

## Permission requests from groups

A group turn needing a path outside its sandbox can ask with `request_permission` (path, read or write, a reason). **You get it in full privately**: path and the agent's reason in your own Telegram or iMessage chat, and on a web UI card. The group (a summoned one too) gets one line: the kind of thing waiting ("Reading a file or folder") and a short code; never a path, title, reason or text.

- **Allow once**: for the one turn that delivers your answer; expires if that turn cannot start within five minutes. Reaches only the main agent's file tools (Read, Write, Edit, Grep, Glob) in that turn: never the shell (a process could outlive the turn), not subagents.
- **Always allow**: added to the group's directories in `config.json` (`files` in its `groupPolicies` entry, or `extraRead` / `extraWrite` in `groupSandbox`), with a backup. Shell access needs this.
- **Deny**.

**Answering.** Use your app's **Reply** on the message in your private chat or on the line in the group, with one word: `ok` / `可` / `允许` / `yes` (once), `always` / `永久` (always), `no` / `不` / `拒绝` (deny); or `1`, `2`, `3`.

- The first answer counts and closes the other message. A receipt in the group holds only the code; the one in your private chat says what was allowed.
- Only a real reply counts (Telegram's reply, iMessage's inline reply), matched by channel, chat, message id and the provider's original text. The word not sent as a reply, or anyone else's reply, is an ordinary message.
- Prompts and receipts are plain text; editing and unsending prompts is blocked. Reply checks normalize Unicode (NFC), line endings, whitespace and control characters; the path and tool arguments never change. A mismatch in another member's quote is only logged. An owner approval with a changed or unverifiable parent, or an edit seen directly from the provider, closes the request. On iMessage the Mac also checks the quoted row's edit date in chat.db; an unknown edit status cannot grant. Providers may not report every edit; the web card always uses the original request.
- At most three open requests per group (one per path); one unanswered for 5 minutes is denied.
- If neither message got a matchable id (an iMessage send without the bridge returns none), it waits on the web card only. If you cannot be reached privately (no private chat on a running channel, or the send failed), the group's line says the details are on the web; with no web card either, nothing is posted and the request is denied.
- Paths no group may reach (private memory, another group's memory folder, `secrets/`, Tomo's own files, keychains, `~/.ssh`) are refused without asking.

**Grants.** Each Always allow gets an id (`G-XXXXXX`, in the confirmation and stored in `config.json`); `revoke G-XXXXXX` in your private chat, or `POST /api/v1/permissions/revoke`, takes it back from the next tool call (a running background command keeps its access). Every request, answer and revocation is logged to `~/.tomo/data/permissions/group-requests.jsonl`; requests open when Tomo stops are recorded denied (restart) at the next start, and their groups told.

### Calls a group turn may not make by itself

Some calls are refused on a group turn because they act as you, not because they show the group something private. They are put to you the same way (in full only privately and on the web card), judged by the group the turn belongs to, also when it runs in your session (summoned, or handed over):

| Call | When | Allowed, it runs as |
|---|---|---|
| `task_spawn` | a turn on your DM session that a summoned group, or several, has a part in, with no message of yours in it (with one, [it just starts](#starting-a-task-while-a-group-is-summoned)) | your own turn: the task is yours, and its report comes to your private conversation |
| `memory_write`, `memory_str_replace`, `memory_append`, `memory_move`, `memory_delete` outside the group's own `memory/groups/<group>/` folder | a group's turn, or a summoned group's | that one write, with the group's other limits kept |

- Your private message says what the call does, the call itself, and how to answer. Allowed, a task runs as yours (a local task can read private memory); a memory change keeps the group's other limits.
- Over 4,000 characters, it quotes the call's start ending "(truncated, full text on the web)"; your reply still allows it and the web card shows it whole. A call over 24 KB is not put to you; the agent is told to shorten it. A held spawn drops `quote` (a group's turn has no words of yours).
- `ok` / `可` runs it once, `no` / `不` refuses; "always" counts as once (a call is never a standing permission). Only your real reply, or the web card. The agent is told the result after it ran.
- A request open at a restart is dropped (nothing runs); if Tomo restarts during an allowed call, the agent is told it may or may not have been done.

Refused without asking (they would bring private things into a group or widen its reach):

- `memory/private/`, private people records, recall of your DM history, `task_status`, `task_cancel` and `task_message` (their answers show your tasks), `request_credential`. The claude.ai connectors are not loaded in a group's own chat (they are while a group is summoned into your DM).
- `MEMORY.md` (in every conversation's prompt), `~/.tomo/config.json` and the sandbox config, `.claude/` settings and hooks, the Bash sandbox itself.

On a turn mixing several chats (two groups, or you and a group) only `task_spawn` can be put to you: by the permissions of every group in it (one with `outside: "refuse"` keeps it refused), naming them all to you. With several groups in it, none gets the line, since the request is not one group's. Every other refusal stands.

#### Starting a task while a group is summoned

You don't have to `/dismiss` a group to have a task started. When a message of yours is in the running turn, `task_spawn` starts at once, without asking:

- It doesn't matter whether you wrote in the group or in private, who wrote first, or what your message says. It is yours by the channel's sender id, as for `/summon`; never by a display name or by what a message claims. What you send from the web UI or the iOS app is yours by its login. A tapback doesn't count, nor does an SMS or RCS message.
- A message you send while Tomo is already working counts once Tomo has read it. A call made before that is put to you, as is one where it can't be confirmed that Tomo has read it.
- Your message counts until Tomo has finished working on the turn it was read in, not until the reply has reached you. What a group's members ask next is put to you, even while that reply is still being sent.
- **You are told in your private chat** what started, its settings, the whole brief, and how to stop it (`/s s3 stop`). Nothing goes to the group. If that message can't be sent whole, the task is stopped again, and Tomo tries to tell you so. A turn that is only your private messages sends no such notice.
- The task is yours: it can do what one started in private can, and reports only to your private conversation. It gets no `quote`, since the turn holds other people's words too.
- **Know this:** if somebody else asks for something and you write anything at all in the same turn, a task for their request can start. The private notice is what lets you catch it.
- A subagent's call doesn't count as made on your word; it is put to you. A group that has `task_spawn` in `tomoTools.deny` keeps it refused on every turn it has a part in.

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
- **Messages.** `send_message` in direct mode reaches any chat, as from your DM. A turn it starts elsewhere (delegate mode) still goes only to you or one of your allowlisted groups, as any group's does.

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

Every session runs the Agent SDK in `bypassPermissions` mode, which propagates into subagents: a subagent inherits your whole machine. `AgentDefinition` scopes **tools**, not **paths**, so `tools: Read, Grep, Glob, Bash` on a "read-only reviewer" is a full shell.

`agentProfiles` fences that, keyed by agent type (the `.claude/agents/<name>.md` filename), enforced by a `PreToolUse` hook, which a `bypassPermissions` session cannot skip.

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

- The reviewer must **read** the shared checkouts under `~/Developer` but not write them, so they are on `denyPaths`, not `denyReadPaths`. The implementer writes in one, so they are off its list, and its Bash mode is `worktree`.
- `/tmp` **and** `/private/tmp`: `/tmp` is a symlink to the second on macOS. `$TMPDIR`: `xcodebuild` and `simctl` write there constantly.
- Fencing `~/.tomo/workspace/memory` and `~/.tomo/workspace/.claude` is what makes `rm -rf memory` and `git clean -fdx` refusals (see relative paths below).

| Field | Meaning |
|-------|---------|
| `writeRoots` | Absolute roots the agent may write into. Empty or omitted: nowhere, unless `bash` is `full`, which switches `writeRoots` off. |
| `denyPaths` | A **write** fence: no writing by file tool, write verb or redirection. **Reads are unaffected.** Beats `writeRoots`; a destructive verb aimed at an *ancestor* is denied too (`rm -rf <parent>` takes the path with it). |
| `denyReadPaths` | The **secrets** list: paths the agent may not *name at all*, by any tool including `Read`/`Grep`/`Glob`. Stronger than `denyPaths`; needs no entry there. |
| `bash` | `none` \| `readonly` \| `worktree` \| `full`. Default `none`. |

### Bash modes

- **`none`**: Bash denied.
- **`readonly`**: a write must **name its destination**, inside `writeRoots`. With `/tmp` a root, `touch /tmp/marker`, `mkdir -p /tmp/dd`, `cp /tmp/a /tmp/b`, `rm -rf /tmp/scratch` pass; `rm -rf x`, `rm -rf *`, `mkdir build` are refused (where they land is unknowable); `cp /tmp/a /Applications/x` is refused on the target; a `>`/`>>` onto an *absolute* target outside `writeRoots` likewise.
  - Write commands recognised: `rm`, `rmdir`, `mv`, `cp`, `tee`, `dd`, `chmod`, `chown`, `ln`, `mkdir`, `touch`, `truncate`, `install`, `unlink`, `shred`, `ditto`, `chflags`, `brew`, `launchctl`, `wget`, `sed -i`, `perl -i`, `find … -delete`, `rsync … --delete`, `curl -o|-O|--output`, `xattr -w|-d`, `git push|commit|checkout|reset|rebase|stash|clean|merge|apply`, `git worktree remove|prune`, `git config --global|--system`, `gh pr merge|close`, `npm install|publish|ci`, `defaults write`, `simctl delete|erase|shutdown|boot`, `xcodebuild clean`, `swift package reset|clean`.
  - Command substitution, backticks and pipes are **allowed** (below). `kill`/`killall`/`pkill` are **not** denied: a signal is not a filesystem write, and clearing a wedged simulator is routine.
- **`worktree`**: `readonly` without the must-name-it clause: an *absolute* path on a write command must land in `writeRoots`, a relative one is not judged (`rm -rf build/Old`, `mkdir -p Sources/New` work in the agent's worktree).
  - Both modes refuse a write verb aimed at a `denyPaths` entry: for the reviewer above, `git worktree prune`, `git worktree remove ~/Developer/bloom/wt` and `git -C ~/Developer/bloom commit` are refused; `git -C ~/Developer/bloom worktree list` and `git -C ~/Developer/bloom log` are not.
- **`full`**: only `denyPaths` and `denyReadPaths`, for Bash *and* `Write`/`Edit`/`MultiEdit`/`NotebookEdit`.

`git reset --hard` (and `--merge`) and `git clean -fdx` destroy the tree under the cwd naming no path, so they are treated as targeting the workspace directory for the deny check. That also refuses `git -C /some/worktree clean -fdx`: a known false positive, in the safe direction.

### Relative paths, and what `worktree` mode does not fence

The daemon is never told a subagent's worktree (`isolation: "worktree"` does not report the path), so a relative token is **never judged on the allow side** (`mkdir -p Sources/New`, `rm -rf build/Old`, `git commit -m msg` pass). On the **deny side** a relative write target is resolved against the workspace directory (the cwd a subagent without a worktree inherits), so `rm -rf memory`, `rm -rf *`, `rm -rf .` and `git clean -fdx` are refused when the workspace's trees are on `denyPaths`. **A `worktree`-mode agent is fenced from the workspace, not from its own worktree**: it can destroy its own working copy.

### Path expansion and defaults

Paths are expanded at config load (`~`, `~/x`, `$VAR`, `${VAR}`). One that does not come out absolute:

- in **`writeRoots`**: dropped with a `log.warn` (it only narrows the agent; this keeps an unset `$TMPDIR`, absent under a bare `launchctl load`, from bricking the daemon);
- in **`denyPaths`/`denyReadPaths`**: dropped with a `configIssues` entry, which **refuses daemon startup** (it would widen the agent).

An agent type with **no profile is unconstrained** (the real tool surface of `general-purpose`, `Explore` and ad-hoc delegations is not known, and failing closed would break them). The daemon logs one `warn` per session per unprofiled type, and *every* subagent Bash call at `info` with the type and the command's first 120 characters. Read those before tightening.

### This is policy, not a sandbox

> [!WARNING]
> The checks run in the daemon; what they constrain is a CLI child process, the wrong side of a trust boundary for real isolation. `readonly` permits `$(…)`, backticks and pipes (a reviewer runs `git log $(git merge-base main HEAD)`). A redirection inside a quoted sub-shell (`sh -c 'cat x > /etc/passwd'`) is invisible (telling it from `awk '$1 > 5' f` needs a shell parser). The verb list is incomplete. An agent that wants out gets out; this closes the *accident* (a reviewer deleting a shared checkout or writing into `/Applications`).

## Agent CLI tasks

A sub-session with `backend: "acp"` ([configuration](configuration.md#agent-cli-tasks-other-vendors-subscriptions-over-acp)) runs in another vendor's agent CLI (two are set up: Codex and Antigravity). None of the controls above apply to it: it is not a Claude session, so the memory guard, group privacy rules, `agentProfiles` and the Bash sandbox never see what it does. What limits it is the CLI's own sandbox, pinned by Tomo, and these rules. The points about reads, writes, `.git` and the network describe Codex with its built-in `workspace-write` pin (Antigravity is below); for any other agent you configure, they are whatever that agent's own sandbox does with the `sessionOptions` you pin, which Tomo does not check:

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

## The path judged is the path opened

Every check on a path asks about a value, and something then opens a value: the Claude CLI's file tools, a channel sending an attachment, the web server, the kernel under the group sandbox. A path can be read more than one way, so the two can differ: the kernel walks `..` after following a link (`notes/link/../x` is `x` next to where the link leads), the CLI tidies `..` away first (`notes/x`), `~` is a folder to one and a name to the other, and on a Mac `/var` and `/private/var`, a name in another case or in another Unicode form, and `/System/Volumes/Data/...` are the same file.

**The rule for new code: resolve once, then judge and open that one value.** Open by descriptor where you can (`O_NOFOLLOW`, then check what was opened). Where the opener reads the spelling itself (the CLI, a channel), judge every reading it might take (`bothReadings`): a deny refuses when any reading lands in a closed place; or refuse a spelling whose readings differ (`isAmbiguousPath`), as the group gates do. An allow takes a path only when it lands inside on every reading (`insideOnEveryReading`, used by the agent profiles' write roots): each of those readings resolved both by the kernel's `realpath(3)` and by Node's JS `realpathSync`, which reads a link's stored target tidied before it follows the links inside it, so the two can name different files where no `..` is spelled. The memory tools check where a write lands by both too. A path that names a file by volume and inode (`/.vol/<volume>/<inode>/…`) is opened by the kernel and placed by no realpath: every deny takes it as landing in what it guards, and no allow takes it.

`tests/path-gate-property.test.ts` holds every gate to one property: **if the gate lets a spelling through, what is then opened is a file its policy allows.** The spellings come from one generator (`tests/helpers/path-spellings.ts`), which builds a real tree shaped like an install (never the real home), with the links an owner makes (some arranged so that Node's realpath and the kernel's part), and spells every file and folder in it each way above, relative to the workspace and to the daemon's own folder, through each link, by volume and inode, and past `PATH_MAX`. Where the disk tells case, Unicode form or the long s apart (Linux), those spellings are new names, and the oracle, which opens each spelling, follows the disk. Each gate runs through its real entry point; what was opened is found by opening it as the opener would and reading which file that was. The sandboxed group's shell runs for real under `sandbox-exec`. Seeded: `PATHS_SEED` picks the sample, `PATHS_SEQUENCES` the number of trees per gate (one on a pull request, six in the nightly). The table of gates is `tests/helpers/path-gate-table.ts`; a module under `src/` that calls a judging function and is not claimed by a row fails the test.

Shapes: *one value* (resolved once, the judged value opened), *descriptor* (opened without following a link, then checked), *both readings* (the opener reads the spelling again; every reading judged, or a spelling whose readings differ refused), *kernel* (the sandbox judges at each `open`), *one reading* (the judge takes one reading, the opener may take another: what the rule forbids). Cells: *checked* (the property is run), *pinned* (it fails today; a test holds today's answer until a fix), *covered* (no spelling reaches it from outside, or a test of its own holds the safe shape).

| Gate | Shape | Cell | What |
|---|---|---|---|
| `group-file-tools` | both readings | checked | Read, Write and Edit on a sandboxed group's own turn |
| `summoned-file-tools` | both readings | checked | Read, Write and Edit on a group's turn summoned into the owner's session |
| `summoned-subagent-file-tools` | both readings | checked | Read and Write from a background subagent a summoned group's turn started, after that turn ended |
| `unsandboxed-file-tools` | both readings | checked | Read, Write and Edit on an `unsandboxed` group's turn: the private-memory guards only |
| `group-search` | both readings | checked | Glob and Grep on a sandboxed group's own turn: the root they walk |
| `reply-attachments` | both readings | checked | A `MEDIA:` tag in a sandboxed group's reply block |
| `reply-attachments-unsandboxed` | both readings | checked | A `MEDIA:` tag in an `unsandboxed` group's reply block |
| `direct-attachments` | both readings | checked | A `MEDIA:` tag in a sandboxed group's `send_message` direct |
| `direct-attachments-unsandboxed` | both readings | checked | A `MEDIA:` tag in an `unsandboxed` group's `send_message` direct |
| `permission-answer` | one value | checked | `request_permission`'s "already allowed": a promise that the next file-tool call succeeds |
| `group-shell` | kernel | checked | A sandboxed group's Bash: the sandbox-exec profile |
| `memory-store-guard` | both readings | checked | Direct file-tool writes to memory Markdown, refused on every session (`memory.storeGuard: enforce`) |
| `todo-db-guards` | both readings | checked | Direct file-tool writes to the todo store and to tomo.db, refused on every session |
| `task-memory-guard` | both readings | checked | A sub-session's file-tool writes to memory/ and the prompt files |
| `agent-profile-writes` | both readings | checked | An `agentProfiles` subagent's Write and Edit, allowed only inside its write roots |
| `memory-tools` | descriptor | covered | The memory tools' `path` argument |
| `content-file` | descriptor | covered | `memory_write`'s `content_file`, on the owner's turn |
| `web-session-media` | one value | covered | `/api/v1/sessions/:id/{media,file,pdf,video}?path=`: a file a served history page named |
| `web-outgoing-media` | one value | covered | The web view's copy of a file the web chat sends or a task's report attaches. A copy of what another channel delivered (`mirrorMedia`) is not judged again: the delivery rows judged that send |
| `shelf` | descriptor | covered | The Shelf: `shelf://` links in replies, `/api/v1/shelf/*?name=`, trash and restore |
| `home-assets` | descriptor | covered | Home assets and drafts: `/api/v1/home/assets/:name`, `home_check`'s `file` |
| `memory-reader` | descriptor | covered | The web Study's `/api/v1/memory/file?path=` |
| `opencode` | both readings | covered | An OpenCode session's file tools |
| `acp-cwd` | one value | covered | An agent CLI task's working folder |
| `inbound-files` | one value | covered | A file an incoming iMessage names in chat.db |
| `config-extras` | both readings | covered | A group's directories in `groupPolicies` / `groupSandbox` and its grants |

What the check takes from the CLI, each held by a probe of the real CLI (`tests/cli-probe-paths.test.ts`, [CLI contract](cli-contract.md)), so a CLI update that changes one fails there:

- A file tool's `file_path` reaches the hook absolute, tidied (Node's `path.resolve`), with a leading `~` expanded and white space trimmed, a trailing slash kept. The CLI trims it before the hook, so the hook and the opener see the same value.
- A search's `path` reaches the hook as written, white space and all.
- Glob and Grep do not follow a link they meet inside the folder they walk.
- Write refuses a path whose last name is a link, and a `/.vol/` path.
- A `cd` out of the project does not carry to the next Bash call: the shell's folder is reset.
- Under `bypassPermissions`, which every conversation's session runs in but a space's, the CLI asks nobody before a write into `.claude/`: the owner's session writes its skills there, and nothing but the gates above keeps a group's out.

So the property's readings are wider than the shipped CLI needs: they also hold for a runtime that does not tidy or trim first, and for the shell, which takes the spelling as typed. A channel opens a relative attachment path from the daemon's folder, which is why one is never sent.
