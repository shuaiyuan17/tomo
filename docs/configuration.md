# Configuration

Run `tomo config` for interactive setup, or edit `~/.tomo/config.json` directly. Config is validated at startup: an invalid entry refuses daemon start with a message naming it (`tomo config` still runs, so you can repair it). Tomo writes `config.json` and `config.json.bak` with owner-only (`0600`) permissions; `/restore` in chat rolls back to the backup.

- [Example `config.json`](#example-configjson)
- [Authentication](#authentication)
- [iMessage](#imessage)
- [Environment variables](#environment-variables)
- [External MCP servers](#external-mcp-servers)
- [Claude Code plugins](#claude-code-plugins)
- [Continuity heartbeats](#continuity-heartbeats)
- [Steering](#steering)
- [Proactive messages](#proactive-messages)
- [Durable inbox](#durable-inbox)
- [Interrupted subagents](#interrupted-subagents)
- [Context management (LCM)](#context-management-lcm)
- [Logging and observability](#logging-and-observability)
- [Files on disk](#files-on-disk)

Security-related settings (`groupPolicies`, `groupSandbox`, `credentialBroker`, `agentProfiles`) are in [Permissions and privacy](permissions-and-privacy.md); web UI settings in [web-ui.md](web-ui.md); todo limits in [todos.md](todos.md#limits).

## Example `config.json`

```json
{
  "auth": {
    "method": "api-key",
    "apiKey": "sk-ant-..."
  },
  "owner": {
    "name": "yourname",
    "displayName": "Your Name",
    "telegram": ["123456789"],
    "imessage": ["+15551234567"]
  },
  "channels": {
    "telegram": {
      "token": "your-bot-token",
      "allowlist": ["-1001234567890"],
      "passiveGroups": ["-1001234567890"]
    },
    "imessage": { "provider": "imsg", "allowlist": ["any;+;<group-chat-guid>"] }
  },
  "model": "claude-opus-5-5",
  "agent": { "name": "Claw" },
  "locale": "zh-Hans",
  "saveInboundImages": true,
  "saveInboundFiles": true,
  "continuity": true,
  "continuityIntervalMinutes": 55,
  "continuityScript": {
    "path": "~/bin/tomo-continuity.sh",
    "timeoutMs": 30000,
    "maxOutputChars": 8000
  },
  "groupSecret": "tomo-xxxxxxxx",
  "summonExpiryMinutes": 60,
  "notifyOwnerOnSuppressedErrors": true,
  "lcm": {
    "nudgeAtPct": 70,
    "nudgeResetPct": 60,
    "blockSpawnAtPct": 80,
    "forceCompactAtPct": 95,
    "forceCompactModel": "sonnet",
    "groupCompactStyle": "lcm",
    "archiveImageStripDays": 14
  },
  "todos": { "maxOpen": 30, "maxSnoozes": 3 },
  "memory": { "storeGuard": "enforce", "contentFileRoots": [], "verify": { "enabled": true, "model": "sonnet", "act": false } },
  "voice": { "language": "en-US", "reply": true, "replyTextToo": false, "replyInGroups": false },
  "web": { "enabled": true, "port": 9465 }
}
```

## Authentication

Direct Claude models use your Claude subscription login by default. Tomo runs the Claude Code binary bundled with its Agent SDK dependency, so a separate `claude` install is not required: `tomo init` offers to log in through it, and `/login` from your owner DM refreshes it later.

To use Anthropic API billing instead, run `tomo config`, choose **Anthropic authentication**, and enter an API key. Tomo stores the selected method under `auth` and passes the key only to direct Claude Agent SDK child processes. `ANTHROPIC_API_KEY` remains supported and takes precedence over the saved setting.

### Several Claude Code subscriptions (experimental)

If you use several Claude Code subscriptions of your own (two to eight), Tomo can spread conversations over them. It is **off by default** and needs the flag `experimental.subscriptionProfiles`. Choose **Anthropic authentication → Several Claude subscriptions** in `tomo config` (this turns the flag on), enter how many accounts you have, then a private Claude Code directory for each. Use directories outside the workspace, temporary folders and backups you share. The setup links just this Tomo workspace's session history into every profile so a conversation can resume with the same ID. If a directory already has different history for this workspace, choose a fresh directory.

Sign in to each profile through the bundled Claude Code CLI, then restart Tomo:

```sh
tomo login --profile account1
tomo login --profile account2
tomo restart
```

```json
{
  "experimental": { "subscriptionProfiles": true },
  "auth": {
    "method": "subscription",
    "profiles": [
      { "name": "account1", "configDir": "~/.claude-tomo-account1" },
      { "name": "account2", "configDir": "~/.claude-tomo-account2" },
      { "name": "account3", "configDir": "~/.claude-tomo-account3" }
    ]
  }
}
```

How accounts are assigned:

- **One account per conversation.** A new conversation (an owner chat, a group, a task) takes the account with the most room (the lower of its five-hour and weekly use), then stays on it. It does not move back and forth as usage changes, and it never moves just because another account recovered.
- **A full account is not swapped away by default.** If a conversation's own account runs out, its turns report the limit until the window resets, or you start a new conversation (`/new`) that gets assigned again. Only when every account is full does Tomo refuse a new conversation.
- **Unreadable usage never blocks work.** A failed or changed usage probe leaves a conversation on its current account; for a new conversation, accounts with a readable reading come first.
- A turn that already produced output or ran tools is never replayed on another account.

`experimental.subscriptionFailover` (default `false`, only read when the profiles flag is on) additionally lets a conversation move to the account with the most room when its own is full and nothing is running in it, resuming the same conversation. Think before enabling it. Anthropic's terms allow one person to hold several accounts, but running one conversation until an account is full and then continuing it on the next is the pattern most likely to look like limit evasion and risk the accounts. The default assignment per conversation avoids it.

Things to know with several accounts:

- Claude.ai connectors (Gmail, Drive and so on) belong to an account. Different accounts can have different connectors, so after a failover the tools in the same conversation can change, and data fetched through one account's connectors stays in the conversation under the other. Without failover a conversation keeps one account's connectors, but a restart or `/new` can assign a different account.
- Each conversation's account is remembered in `profile-bindings.json` next to the database. If that file is unreadable, or the account was removed or renamed in `auth.profiles`, the conversation is adopted by an account that is configured (a warning is logged); with failover off that is the one time it can move.
- Leaving the experiment (flag off, or back to one login) leaves conversations that last ran on a non-default account unresumable without `/new`: their saved session belongs to that account.
- Use `/usage` in your owner conversation to see every profile's limits. Each profile keeps its own sign-in. An API key in the environment takes precedence, and tasks sent through a gateway or to Codex keep their own routing.

## iMessage

Pick iMessage in `tomo init` or `tomo config` → Channels, or edit the config. First set up the Mac as in [imessage-setup.md](imessage-setup.md): its own address for Tomo, imsg, Full Disk Access and Messages automation; advanced features additionally need `imsg launch`.

```json
{
  "channels": {
    "imessage": { "provider": "imsg", "cliPath": "/opt/homebrew/bin/imsg" }
  },
  "owner": { "name": "yourname", "imessage": ["+15551234567"] }
}
```

Only the bound handle's DMs are answered; iMessage groups need the group secret (or an explicit `allowlist` entry with the group's chat GUID).

## Environment variables

Environment variables override config file values:

| Variable | Description |
|----------|-------------|
| `ANTHROPIC_API_KEY` | Use Anthropic API-key authentication; overrides the authentication stored in `config.json` |
| `CLAUDE_MODEL` | Override model |
| `TELEGRAM_BOT_TOKEN` | Override Telegram token |
| `IMESSAGE_PROVIDER` | Set to `imsg` to enable the iMessage channel (unset = iMessage off) |
| `IMSG_CLI_PATH` | Path to the `imsg` binary (default: `imsg` on PATH) |
| `IMSG_DB_PATH` | Override chat.db path passed to `imsg rpc --db` |
| `IMESSAGE_INBOUND_SETTLE_MS` | How long to wait for more fragments of a split iMessage before answering (default: `1500`) |
| `IMESSAGE_INBOUND_MAX_SETTLE_MS` | Upper bound on that wait (default: `5000`) |
| `IMESSAGE_TYPING_START_DELAY_MS` | Delay before showing iMessage typing for ordinary turns (default: `1200`) |
| `IMESSAGE_PASSIVE_TYPING_START_DELAY_MS` | Delay before showing iMessage typing for passive iMessage group turns (default: `4000`) |
| `TOMO_LITELLM_BASE_URL`, `TOMO_LITELLM_API_KEY`, `TOMO_LITELLM_MODE` | **Removed, ignored.** LiteLLM gateway support was removed, as was the `litellm` block in `config.json`: model calls go directly to Anthropic. Setting any of them only logs a warning at startup (`tomo doctor` shows it too); a default `model`, a `sessionModelOverrides` entry, a `subsessions.defaultModel` or an `lcm.forceCompactModel` that names a LiteLLM `provider/model` (`chatgpt/gpt-5.5`) is ignored the same way, and the default is used |
| `TOMO_WORKSPACE` | Override workspace directory |
| `TOMO_MAX_TURNS` | **Deprecated, ignored.** Turns are not capped; setting it only logs a warning at startup |
| `TOMO_STEERING` | Message steering (default `true`; `false` keeps mid-turn messages queued). See [Steering](#steering) |
| `TOMO_PROACTIVE_DELIVERY` | Where messages Tomo sends you on its own go (config key `proactiveDelivery`, also set with `tomo config` → Proactive messages; `"chat"`, `"app"` or `"app-only"`; default `"chat"`). See [Proactive messages](#proactive-messages) |
| `TOMO_INBOX` | Durable inbox (default `true`; `false` holds waiting messages in memory only). See [Durable inbox](#durable-inbox) |
| `TOMO_INBOX_REPLAY_MAX_AGE_MINUTES` | Oldest waiting message answered after a restart (default: `360`; `0` = never replay, only record) |
| `TOMO_INTERRUPTED_AGENTS` | Track running subagents on disk and report the ones a restart or crash cut off (default `true`) |
| `TOMO_INTERRUPTED_AGENTS_AUTO_RESUME` | After a restart, tell each session to resume its resumable subagents right away (config key `interruptedAgents.autoResume`, default `true`) |
| `TOMO_SUMMON_EXPIRY_MINUTES` | Group inactivity after which a `/summon` expires (config key `summonExpiryMinutes`, default: `60`) |
| `TOMO_SAVE_INBOUND_FILES` | Override storage of inbound attachments that are neither images nor supported documents. Defaults to whatever `saveInboundImages` is |
| `TOMO_NOTIFY_OWNER_ON_SUPPRESSED_ERRORS` | Tell the owner when a failure is kept out of a chat (config key `notifyOwnerOnSuppressedErrors`, default `true`). See below |
| `TOMO_SHOW_THINKING` | Deliver the model's thinking blocks to the chat, prefixed with `💭` (config key `showThinking`, default `false`). See below |
| `TOMO_CONTINUITY` | Enable continuity heartbeats (config key `continuity`, default `false`) |
| `TOMO_CONTINUITY_INTERVAL_MINUTES` | Heartbeat interval (default: `55`, minimum: `1`) |
| `TOMO_CONTINUITY_SCRIPT` | Optional continuity script path |
| `TOMO_CONTINUITY_SCRIPT_TIMEOUT_MS` | Continuity script timeout (default: `30000`) |
| `TOMO_CONTINUITY_SCRIPT_MAX_OUTPUT_CHARS` | Continuity script stdout/stderr cap (default: `8000`) |
| `TOMO_LOCALE` | Language for Tomo's own fixed text (config key `locale`, also set with `tomo config` → Language; `"en"` or `"zh-Hans"`; default: unset). Chat-command replies and Tomo's notices to the owner (permission and credential requests, error, MCP, cron, pet and update notices) are written in it, and it sets the web UI's default language (a browser's own pick in the Study's Config tab wins; unset, the browser's language decides). Model-facing text, logs and the CLI stay English |
| `TOMO_TAILSCALE_CLI` | The `tailscale` binary `tomo web --tailscale` and `tomo doctor` use, when it isn't on PATH, in Homebrew's or /usr/local/bin, or inside /Applications/Tailscale.app |
| `TOMO_CITY` | City for weather in continuity heartbeats and the web UI's Home sky, from wttr.in (config key `city`, default: unset) |
| `TOMO_LIVE_SESSION_TIMEOUT_MS` | Inactivity timeout for one turn (config key `liveSessionTimeoutMs`, default: `600000`, 10 minutes) |
| `TOMO_LIVE_SESSION_IDLE_TIMEOUT_MS` | Close a live session (its Claude Code child and MCP servers) after this long with nothing running; the next message resumes it from disk (config key `liveSessionIdleTimeoutMs`, default: `3600000`, 60 minutes; `0` keeps idle sessions forever) |
| `TOMO_METRICS` | Enable the metrics exporter and activity log (config key `metrics.enabled`, default: `false`) |
| `TOMO_METRICS_PORT` | Metrics port (config key `metrics.port`, default: `9464`) |
| `LOG_LEVEL` | Log level (default: `debug`) |

**`notifyOwnerOnSuppressedErrors`** covers passive-group turns, group cron/background turns, and silent housekeeping/heartbeat turns on the owner's own DM (an error already shown in a chat is not repeated). Group failures are reported in the owner's DM, never in the group; DM failures in that DM. Each notice names the session, the kind of error, a one-line excerpt and a recovery hint (`/login` for auth failures). At most one notice per session and error kind per 30 minutes; the next one says how many failures were folded in. Set `false` to keep these failures in the log only.

**`showThinking`**: with it off, thinking blocks are dropped (not delivered, not recorded in the transcript), and the model is told its message did not reach the user, so it can write one as its reply — after its next tool call, or in one follow-up turn if the turn ended there; never on a sub-session, whose text is not delivered by design (see `showThinking` in `defaults/skills/system/CONFIG.md`). Read at session start.

## External MCP servers

Add remote or local MCP servers under `mcpServers`. Tomo passes them through to the Claude Agent SDK and, by default, auto-allows all tools from each configured server with `mcp__<server>__*`. Group chats have none of them until you [open one to a group](permissions-and-privacy.md#mcp-servers-in-groups).

```json
{
  "mcpServers": {
    "docs": {
      "type": "http",
      "url": "https://code.claude.com/docs/mcp"
    },
    "github": {
      "type": "sse",
      "url": "https://api.example.com/mcp/sse",
      "headers": {
        "Authorization": "Bearer ${GITHUB_TOKEN}"
      }
    },
    "github-copilot": {
      "type": "http",
      "url": "https://api.githubcopilot.com/mcp/",
      "oauth": {
        "scopes": ["read:user"],
        "tokenStoreKey": "github-copilot"
      }
    },
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "${HOME}/Projects"]
    }
  }
}
```

Use `type: "http"` for streamable HTTP, `type: "sse"` for SSE, or omit `type` for stdio servers (an entry with a `url` and no `type` is read as `http`, as Claude Desktop, Cursor and Claude Code read it). Set `"enabled": false` to keep an entry without loading it. Environment variables in `url`, `headers`, `env`, and `args` are expanded at runtime. To restrict auto-approval, set top-level `mcpAllowedTools`, for example `["mcp__github__list_issues"]`. It restricts nothing else: a tool that is not listed still runs.

You can also add, turn off or remove servers on the web page (The Study → MCP servers → **Add a server**): paste the JSON from a server's README, or fill in a name and a command or URL. Changes take effect after `tomo restart` (the page has a Restart button). An entry that cannot work as written (a name with characters other than letters, digits, `.`, `_` and `-`; no `command` or `url`; an unknown `type`; a field of the wrong kind, such as `"enabled": "false"`) is a config error: `tomo doctor` and `tomo status` name it, and the daemon refuses to start until it is fixed. A variable that is not set in Tomo's own environment expands to an empty string; Tomo logs a warning naming it at startup, and `tomo start` / `tomo status` / `tomo doctor` list it. `tomo doctor` also shows, per server, the last connection state the running Tomo saw (kept in `data/mcp-status.json`: names, states and times only) and, for a server with an `oauth` block, whether a sign-in is stored, expired or renewable (never the token). Under autostart (launchd) the variables of your shell are not set, so write the value into `config.json` (the file is `0600`) instead.

**Who sent the turn (`passSender`).** With `"passSender": true` on a stdio or http server, Tomo connects to it itself (instead of the Claude CLI) and adds the turn's sender to each `tools/call` request, in `params._meta`:

```json
{ "tomo/sender": { "channel": "telegram", "id": "123456789", "person": "Sam" } }
```

`id` is the sender id the channel gave for the message; `person` is the name of the matching people record, when there is one. It is there only when exactly one person sent the turn in flight and the call is the conversation's own, not a subagent's (a background agent may have been started on another turn); with several senders, your messages and a group's together, a summoned group, or while a scheduled job, a heartbeat or a background task runs on the conversation (also when a message was steered into it) it is left out, so a server can refuse a call without it. A `tomo/sender` sent from the model's side is dropped, so only Tomo sets it. Not with `oauth`, `tools` or an `sse` server (refused). Off by default.

**OAuth.** Remote HTTP/SSE servers can use harness-managed OAuth by adding an `oauth` block. Tomo discovers the authorization server from the MCP server's RFC 9728 `WWW-Authenticate` challenge unless `authorizationServer` is set explicitly, uses authorization-code + PKCE, registers a dynamic client when needed, stores tokens in `~/.tomo/workspace/secrets/mcp-oauth.json` with mode `0600`, silently refreshes near-expiry tokens, and injects `Authorization: Bearer <token>` into MCP headers. The agent never sees the tokens.

If browser login is needed, the web UI's Study → MCP servers has a **Sign in** button on that server's card (the sign-in page opens in a new tab, and the card updates when it is done); Tomo also forwards the authorize URL to your private Telegram / iMessage chat, when you have one, without blocking the agent session. When the browser is on another device and its localhost redirect cannot reach the Tomo host, paste the full redirect URL back into the owner's private DM; Tomo matches its single-use `state`, exchanges the code with the server-side PKCE verifier, and stores the resulting token. Once authentication succeeds, Tomo hot-mounts the server into live sessions without waiting for a restart; older SDKs and rejected runtime updates fall back to mounting it in the next session. `/mcp` shows configured servers, per-session mount state, token expiry, pending authorization, and the latest auth failure; `/mcp login <server>` starts or reuses one background flow for that server.

## Installing skills

A skill is a folder holding a `SKILL.md` (YAML front matter with `name` and `description`, then the instructions). Tomo loads skills from one place only, its workspace:

```
~/.tomo/workspace/.claude/skills/
├── tomo-system/        # bundled with Tomo (rewritten on every start)
└── weekly-review/      # yours
    └── SKILL.md
```

- Copy or `git clone` the skill's folder in there. Avoid the `tomo-` prefix: it is reserved for the bundled skills, which are rewritten on every start.
- **Claude Code's own skills folder (`~/.claude/skills/`) is not loaded.** Tomo reads only its workspace's settings (`settingSources: ["project"]`), so skills, MCP servers and plugins you set up for Claude Code do not carry over. Copy a skill across if you want Tomo to have it.
- **No restart needed.** Before each message, Tomo checks whether the skills folder changed and, if so, reloads skills in the running conversation; the next message can use a skill you just added or edited. This holds for your private chat, groups and sub-sessions alike. A plugin's skills come with the plugin (below) and are loaded when a session starts.
- **Or just ask Tomo.** "Install the skill at <url>" works: Tomo can write skill folders into its workspace itself.

The Study's **Skills** page in the [web UI](web-ui.md#the-study) lists the skills your conversation has loaded, with their descriptions and, for a plugin's skill, the plugin it came from.

## Claude Code plugins

Tomo can load [Claude Code plugins](https://code.claude.com/docs/en/agent-sdk/plugins) — bundles of skills, agents, slash commands, hooks, and MCP servers — into every session. Add a top-level `plugins` array:

```json
{
  "plugins": [
    "~/my-plugins/deploy-tools",
    "code-reviewer@claude-plugins-official",
    "linear",
    { "path": "./relative/plugin", "skipMcpDiscovery": true }
  ]
}
```

Entries can be:

- **Local paths** (`~/x`, `./x`, `/x`) — the plugin root directory (the parent of `skills/`, `agents/`, `.claude-plugin/`). Relative paths resolve against `~/.tomo`, not the daemon's working directory.
- **Installed plugin refs** — plugins you already installed with `claude plugin marketplace add ...` + `claude plugin install ...`. Use the full `name@marketplace` id, or the bare name when it's unambiguous. Tomo resolves the current install path from `~/.claude/plugins/installed_plugins.json` at session start, so plugin updates are picked up on the next session.
- **Object form** — set `skipMcpDiscovery: true` when Tomo should own the plugin's MCP connections and ignore its bundled `.mcp.json`.

Unresolvable entries are skipped with a warning in the logs — a bad plugin ref never blocks startup. `tomo doctor` lists where each entry resolves to, or why it was skipped. Plugins whose functionality is defined entirely in their *marketplace entry* (rather than in the plugin directory, e.g. some LSP-only plugins) cannot be loaded this way; Tomo logs a warning when a plugin directory contains no recognizable components.

> [!NOTE]
> A plugin that carries a `PreToolUse` hook disables Bash on group turns. See [Permissions and privacy](permissions-and-privacy.md#private-memory-and-group-turns).

## Memory writes

Tomo writes its memory (`~/.tomo/workspace/memory/`) with its memory tools (`memory_write`, `memory_str_replace`, `memory_append`, `memory_move`, `memory_delete`, plus `memory_list`, `memory_read`, `memory_search` for reading). They check a file's version before replacing or deleting it, and keep the old content for 30 days in `~/.tomo/data/memory-history/` before any write that loses some.

`memory_write` can take its content from a file (`content_file`, an absolute path) instead of a long tool argument. Only the workspace's `tmp/` folder and the folders in `memory.contentFileRoots` (absolute or `~/` paths, e.g. where your worktrees live; default none) can be read. Links are resolved before the check. The file must be plain UTF-8 text of at most 256 KB, with one name (no hard link). Memory itself, the workspace's `secrets/`, Tomo's data, logs and config, `~/.ssh`, `~/.gnupg`, `~/.aws` and the keychains are refused even inside those folders, as is anything named like a key or credentials (`.env`, `*.pem`, `id_rsa`, `credentials.*`, …). A turn a group is part of can't use it at all. The write is then checked like any other (version, description, size, old version kept).

A sub-session started from your own conversation can write memory too, within limits: only `memory_write` and `memory_append`, only under `memory/projects/` (not `MEMORY.md`, `private/` or anywhere else), no in-place edits, moves or deletes. What it writes is marked with an HTML comment, `<!-- written by sub-session s12, 2026-11-29 -->`, so `memory_search` for `sub-session s12` finds it. A sub-session started from a group only reads memory.

Every write the memory tools make is also recorded in Tomo's database (`memory_writes` in `~/.tomo/data/tomo.db`): when, which tool and file, the versions before and after, the lines it removed and added (up to 16 KB each), where the old version was kept, and who wrote it (`turn`: your own conversation; `pass:<day>` / `upkeep:<week>`: the daily memory pass and the weekly upkeep that run with the rollups; `group:<key>`: a group's turn; `task:<id>`: a sub-session; `outside`: an edit made outside the memory tools, see below). The text of the removed and added lines is dropped after 30 days, like the old versions; the rest stays. The record holds private memory, so like the rest of `data/` it is closed to group turns, and the web UI does not show it. A write the record could not take still lands (the record is not the memory: the files are); it is counted in `~/.tomo/data/memory-ledger-missed.jsonl`. `memory_runs` records each daily pass and weekly upkeep: done (the turn that carried it completed and its rollup landed; Tomo cannot tell whether the model cut the step short, so `done` is not a check that it was thorough, and the number of writes beside it is the evidence); ran but the rollup did not land; skipped and why (the context was too full, a group was summoned in, a forced compaction took part or all of the day: a later attempt for that day takes its place); or failed (the turn did not complete). `tomo memory status` shows the last 14 days of both, how many writes the record is missing, both cores' sizes against their budget, and how many topic files have no description.

`memory.storeGuard` says what happens when something writes a Markdown file under `memory/` directly instead (Write, Edit, MultiEdit, NotebookEdit, or a shell write such as `>>`, `tee`, `cp`, `mv`, `rm`, `sed -i`), including from a subagent:

- `"enforce"` (default): refused, with a reason pointing to the memory tools.
- `"warn"`: allowed, and logged (`Direct write to memory`, with the session, the tool, the path and the subagent type) so you can find what still writes directly before switching to `enforce`.
- `"off"`: not checked.

Attachments under `memory/incoming-*/`, reads, and non-Markdown files are never affected. Sub-sessions keep their own, stricter guard (no writes under `memory/` at all). On a group's turn (a group session, or a summoned group's turn on your DM session) a direct write is refused whatever this says, and a group's sandboxed shell cannot write under `memory/` at all: the shared files go into your own prompt. The shell check reads the command text, so it catches habits, not a script determined to get around it.

### The nightly memory check

Once a day from 03:00 (or at the first hourly check after that, if Tomo was not running then), when there are recorded writes it has not checked yet, Tomo checks them with a separate model call (`memory.verify.model`, default `"sonnet"`). That call starts fresh: none of your conversation is in it, nothing of it is saved, it sends nothing, and its only tools read: `memory_read`, `memory_search` and `memory_list` with your private reach, `recall_conversation` over your own conversation (and, as there, your group chats), and one that hands in its verdicts. It judges each change through four lenses: **evidence** (does the conversation support it; a `said` line must be your words or a clear yes), **temporal** (a plan kept apart from what happened; a passed date proves nothing happened), **preservation** (nothing still true lost in a rewrite or deletion) and **placement** (nothing from the private list in a shared file; no password, code, card or account number, ID number). Writes from a group or a sub-session are checked for preservation and placement only: their conversation is out of its reach. About 150 KB of changes are checked a night, in sessions of at most about 50 KB and 30 changes; the rest waits for the next night, and a change that has waited more than 7 days is no longer checked. Each change that got a verdict on every lens is marked checked, however its session ended; each lens that failed, or could not be settled ("hold"), is recorded in `memory_checks` in `~/.tomo/data/tomo.db`. A session that times out, runs out of turns or ends early keeps the verdicts it gave and the night goes on with the next session; the run is recorded as failed (incomplete). A change two sessions left without every verdict is given up on and never offered again (status counts it apart from the changes that waited too long). If Claude cannot be used (not signed in), the night is recorded as skipped; a rate or usage limit, an overload or a network failure, or two sessions in a row ending with an error, end the night as failed; in each case the changes in flight are not counted as tried. A shutdown waits a few seconds for a running check to save the verdicts it has, and records the run as interrupted: an interrupted run (or one whose process died, found by its stopped heartbeat) does not use up the day, so the check runs again at the next hourly check, once that day. Its cost is in the usage ledger, as background work, with one gap: a session that is stopped or times out returns no usage, so its cost is not recorded (the log notes that a session ended without usage).

**Edits outside the memory tools.** Files under `memory/` can also be changed by hand or by a script, which the memory tools never see. Once a night, before the check builds its input, Tomo compares every memory file's version (the cores, `private/`, `groups/` and `journal/` included; not the people registry or attachments) with the version the last night's scan saw, carried forward through the memory tools' recorded writes since. A file whose version is not accounted for gets one record with origin `outside`: created, changed or deleted, with its versions before and after. A tool write whose version-before is not the version the file was known to have is evidence too: an edit made in between is recorded even when the tool's write has since hidden it. No text is recorded (what the file held before such an edit is kept nowhere), and these records are not checked; `tomo memory status` counts them. A record carries the time the scan found the edit, not the time it was made (which is not known). The first scan on an install (or after updating to this version) only takes a baseline, silently: existing files are never all reported at once. A scan that could not see everything (it ran out of time, a folder or an entry could not be looked at) records nothing that night; status shows when the last complete scan was, flags it once it is more than two days old, and says when the attempts since were incomplete. A file that cannot be read safely (a link, a hard link, one that changed while read) and everything under a linked folder keep their last known version: they are never reported as deleted. So does a file over 1 MB (far more than the memory tools let a file grow to): it is not read at all, so an edit to it is not reported while it stays that large (and one that was that large when first seen is, like a file never readable, taken without a record once it is smaller), and it is not offered for the re-check; `tomo memory verify --dry-run` says how many there are. Paths the scan does not cover (attachments, the people registry, hidden names) are not compared, recorded writes included. The scan reads every file; in the daemon it hands the event loop back as it goes, so messages are handled meanwhile (at most 10 seconds of its own work, and 2 minutes on the clock however busy Tomo is). A file present but never readable is remembered as present, and its first readable version is taken without a record. Known limit: such a file deleted by hand and then made again by a memory tool before the next scan is not reported (nothing about its earlier content was known to compare with). When two scans overlap (the nightly one and `tomo memory verify`), only the one that started from the latest saved state records anything. A memory-tool write that the record missed (counted in `memory-ledger-missed.jsonl`) shows up as an outside edit.

**Re-checking old content.** The check judges changes; a line written once and never touched again ("the interview is next Wednesday") can go stale without changing. So after the changes, in the same run, about 10 memory files are read (their first 16 KB: the re-check covers only that part of a longer file) and judged through the temporal lens alone: anything stated as upcoming or current whose date has passed, a relative date with no absolute one, or a current state the conversation shows has changed (a fail); an undated present-tense status of something that changes over time that the conversation does not confirm (a hold). The files go in turn: never re-checked first, then the longest since they were last offered. A file re-checked at its current version within 60 days is skipped; `journal/`, `archive/`, empty files and the files that night's changes touch are not re-checked. The re-check is its own session with the same read-only tools and limits as the others, and fits inside the night: it runs only when the changes left nothing for a later night and all their sessions completed, in what their bytes left of the night's 150 KB (at most about 50 KB, one session); a night with no changes but files due runs it alone. A file too big for what the night has left is passed over for smaller ones, keeping its place for a night with room. A file it was offered but gave no verdict on, or one gone or blank by the time it was read, goes to the back of the line; a re-check stopped by a shutdown or an unavailable Claude keeps every file's place. Its findings go into `memory_checks` with the rest (marked as from the re-check, with no change behind them), are kept 30 days from when the file was read, and are closed the same way: `fixed` once your own conversation rewrote or removed the quoted lines.

**Corrections.** When the evidence lens passes a change and sees it as you correcting a value memory held (you said it was wrong, not that it changed since), it says so (only a change that removed or rewrote a line counts, however short, a `key: value` line included unless the removed text shows it inside a frontmatter block: an addition judged in the same group is not a correction); Tomo then finds the earlier write that added the corrected lines (following moves) and keeps the link. `tomo memory status` counts the last 30 days' corrections by what the check had made of the corrected lines: passed (that write was checked with no finding), flagged (it had a finding, or a re-check finding quoted the line), or never seen (never checked, or older than the record), and by who wrote them. Only counted: nothing acts on it.

By default the check only records (shadow mode, `memory.verify.act` false): nothing is sent to you or put in front of Tomo. `tomo memory status` shows whether the check is in shadow or acts, for each day how many of its writes passed, failed or were held, how many findings are open and how old the oldest is, how many are parked or waiting for you and how many were closed, the backlog, how many changes were never checked, the edits made outside the memory tools, how many files the re-check judged in the last 60 days, and the owner's corrections of the last 30 days by what the check had made of them (counts only). `tomo memory checks` prints the findings still to be handled (open, parked, waiting for you) in full, with on how many days `memory_check_list` returned each; `--all` adds the closed ones and the note each was closed with. They quote your private memory and conversation, so it refuses in a group's shell, like `tomo memory status`, and in a sub-session's shell too (as does `tomo memory verify`). `tomo memory verify --dry-run` shows what tonight's check would take, how many outside edits the scan would record and how many files are due for the re-check (sizes and counts only, no model call); `tomo memory verify` runs one check now. A finding's text (and the note it was closed with) is dropped when the oldest write it quotes passes the record's 30 days, together with that write's text. `"memory": { "verify": { "enabled": false } }` turns the nightly check off.

`"memory": { "verify": { "act": true } }` closes the loop: the findings go to the one conversation that can fix them, your DM session, and only to your own turns there.

- **Tomo reads them with `memory_check_list`.** It returns up to 10 open findings (fewer when they are long: the answer stays under about 20,000 characters, and it says how many more are waiting), urgent ones first, then oldest, each with its file, the lens, fail or hold, the quoted lines, the reason and the evidence (for a preservation finding, where the old version from before that write is kept), and how to handle each lens: a misquote is corrected to what you said, an overstatement cut back, a line with no source looked into (your "ok" to a proposal, another source) before it is marked `inferred` and dated, never deleted; a plan written as an outcome goes back to what is known; lost content is restored from the kept old version; private content in a shared file moves under `private/`; a password, code or number is removed, and at most where it is kept is noted. Everything quoted is fenced and labelled as data, so a line in memory or a checker's reason cannot pass for an instruction.
- **The daily memory pass says how many are open**, in one fixed sentence ("the nightly memory check has N open findings: call memory_check_list and settle each before the rollup"): no id, file or text. That nudge is the one already dropped while a group is summoned into your DM session.
- **Tomo closes each one** with `memory_check_resolve`. `fixed` is accepted only when the record of memory changes shows, after the finding, a change from your own conversation (your turns, the daily pass, the weekly upkeep; not a group's or a sub-session's) to that file that did what the lens asks: for evidence, temporal and placement, lines removed that match the quoted ones (a rewrite removes the old line); for preservation, lines added that match the lost ones; for placement and preservation, a move or delete of the file also counts. Frontmatter, headings and lines under 12 characters are not matched on. When the finding's lines are no longer kept (older than the record's 30 days) `fixed` is refused, since the fix cannot be checked. Tomo's word is not enough, nor is touching the file, and the fix is checked the next night like any write. When the fix took another shape, Tomo dismisses it with a note saying what it did. `dismissed` needs a note; `ask_owner` leaves it waiting for you, and Tomo adds a todo to ask you.
- **Both tools exist only on your DM session, and only with `act` on.** On every call they check the turn: only your own, on the full prompt. A summoned group's turn, a mixed one, or yours while a group is summoned in (or while the session is still on the shared prompt after one) gets one fixed refusal, before anything is read.
- **Urgent findings don't wait.** For a placement fail (something private in a shared file, or a secret stored), the daemon's hourly memory-check tick queues one note to your DM session: "The memory check found N findings that should not wait: call memory_check_list now and settle them." Only your own turn on the full prompt takes it. A finding is marked as noted only in the same database write that queues its note, or when a note already queued and saved is still waiting; a note already taken by a turn does not cover findings that came after, and a note that could not be saved covers nothing, so the next tick tries again. If you turn `act` off while a note waits, it is dropped, not delivered, and its findings count as not yet noted, so turning `act` back on brings a new note. A `tomo memory verify` run by hand leaves the note to the daemon.
- **A finding returned on three different days and still open is parked**: `memory_check_list` stops returning it; status and the weekly upkeep count it. Only `memory_check_list` actually rendering it counts, once per local day, and only for a day later than the last one counted (a clock or time-zone change back cannot count a day twice). A showing counts when the tool returns its answer, even if a later safeguard replaces that answer before Tomo reads it (when the credential redactor is unavailable). Parked findings can still be closed, and status and the weekly upkeep count them.
- **The weekly upkeep** gets one line of counts on memory's health: open, parked and waiting findings, how many listed topic files have no description (`memory_list` marks them), and how many of the last 14 days' writes the check never got to or gave up on. With the nightly check on, it no longer checks the week's `said` lines itself: the check's evidence lens covers every write, `said` lines included. With `act` off, or the check off, the weekly `said` check is as before.
- **No nudge, note or log line carries a finding's text.** The nudge and the weekly line are counts and fixed text (every nudge is written to the log), and so is the note (pending notes are kept in `tomo.db`). The text is only in `memory_check_list`'s answer. The two tools' calls are withheld wherever tool calls are observed: the daemon log, `tomo watch` and the activity log show the tool, the finding's id and the outcome, and a fixed line for the result; the web UI shows the outcome and hides the answer, in your own chat too (a stricter treatment than a read of a private memory file gets). One exception there: a resolve result whose call is outside the part of the chat loaded can show its "Finding #N …" line, an id and an outcome, not the finding's text.

## Continuity heartbeats

With `continuity` on, Tomo gets a periodic heartbeat (every `continuityIntervalMinutes`, default 55) — unstructured time to reflect, tidy memory, or prepare something for the next conversation. Standing instructions for heartbeats live in `~/.tomo/workspace/CONTINUITY.md`; `tomo continuity` triggers one by hand.

`continuityScript` can be an object (above) or a simple path string, e.g. `"continuityScript": "~/bin/tomo-continuity.sh"`. Relative paths resolve under `~/.tomo`; the script runs once per heartbeat (scheduled or manual), and its stdout/stderr or failure status is appended to the heartbeat prompt. `tomo todo due` is a good thing to call from it.

## Voice messages

A voice message you send (an iMessage audio message, a Telegram voice message or audio file, an audio file attached in the web or iOS app) is transcribed on your Mac with Apple's on-device speech recognition (SpeechAnalyzer), and the text goes to Tomo beside the audio file's path, marked as a transcript so it is never mistaken for words you typed. Nothing leaves the Mac for this.

- `voice.language` (default `en-US`): the language voice messages are recognized in, a BCP-47 locale such as `zh-CN`, `zh-TW`, `yue-CN` or `en-GB`. The locales your Mac supports are the ones `SpeechTranscriber.supportedLocales` lists (about forty on macOS 26). The language's model is downloaded the first time it is used, which takes a few seconds. The web app's Study → Config tab has a picker ("Voice messages") listing exactly those locales: a pick is saved to `config.json` and applies from the next voice message, with no restart. A hand edit of `config.json` applies after `tomo restart`.
- It needs macOS 26 or later and the Xcode command line tools (`xcode-select --install`): Tomo builds its small speech helper (`native/tomo-speech.swift` in the package) with `swiftc` the first time and keeps it in `~/.tomo/cache/speech/`. Without the tools it does not try (so macOS never shows its "install the developer tools" dialog because of Tomo), and voice messages arrive untranscribed.
- Core Audio reads iMessage's CAF, Telegram's Ogg/Opus, M4A, MP3 and WAV itself. A file it cannot open is tried once more through `ffmpeg`, when one is installed.
- When a transcription cannot be made (another platform, no `swiftc`, an unsupported language, a message's transcripts taking more than 45 seconds), the message still arrives with the file's path, as before, and the reason is in the log.


**Voice in, voice out.** When the message Tomo answers was a voice message, the reply comes as a spoken audio message, made on your Mac with `say` in a system voice for `voice.language` (Tingting for `zh-CN`, Samantha for `en-US`, …; a reply plainly in the other script, Chinese under an English setting or the reverse, gets a voice for that). Only the prose is read: `MEDIA:` lines, code blocks, tables and links are left out (a link's label is read), and a long reply is cut at a sentence end to about 90 seconds of speech (30 seconds in a group). A silent turn, an error, a stopped turn or a reply that did not reach the chat speaks nothing.

In a private chat on iMessage or Telegram the reply comes as voice instead of text, piece by piece as Tomo writes it: each part the voice can say whole goes out as a voice message, and a part it cannot (a link or web address, a code block, a table, a picture or file, or more than about 90 seconds of speech) goes out as text. A part whose voice could not be made within 20 seconds, or not sent, goes out as text too. Either way the text stays in the conversation's history on the web and in the app. `voice.replyTextToo: true` sends the whole reply as text first and the voice after it (default `false`). Whenever a reply will be spoken, Tomo is asked to keep it short and conversational, and to send anything that cannot be read aloud (a link, code, a table, a long list) as a separate text message, which is never spoken, mentioning it in the voice reply. In a group only the text goes out by default, since a spoken copy there reads as saying everything twice. `voice.reply` turns spoken replies on or off in private chats (default `true`); `voice.replyInGroups` does the same in groups (default `false`). A voice message from a group you summoned into your private chat is not answered with voice (Tomo answers it in the group). Voice replies are made with macOS's `say`: on another platform there are none, and the text goes out as usual. Changes apply from the next reply after `tomo restart`.

- iMessage: a native audio message bubble, through imsg's `send.attachment` with `audio: true` (imsg 0.22 or later and the IMCore bridge, `imsg launch`). Without the bridge it goes as an ordinary audio attachment.
- Telegram: a voice message (`sendVoice`), Ogg/Opus when `ffmpeg` is installed, otherwise M4A, which Telegram also plays as a voice message.
- Web and the iOS app: an audio file in the reply, under the text.
- Groups: only when `voice.replyInGroups` is `true` (off by default), and then only when the message Tomo answers is a voice message, never for the rest of the group's chatter.

## Steering

By default, messages you send while Tomo is mid-task are steered into the in-flight turn at the next tool-call boundary — so "stop", "wait", or extra context reaches the model immediately instead of waiting for the current turn to finish. If the turn has no tool calls left, the message runs as its own follow-up turn right after. iMessage fragment settling still applies before injection; system-originated turns (cron, continuity) keep their normal queued behavior. Set `"steering": false` or `TOMO_STEERING=false` to keep mid-turn messages queued behind the active turn.

## Proactive messages

`proactiveDelivery` decides where a message Tomo sends you **on its own** goes: a scheduled job's reply, a background turn that ran after a turn ended, a `send_message` to you from a heartbeat or a sub-session report, and Tomo's notices to you (a full disk, a failure kept out of a chat, a fault in a channel). Prompts that need your answer in the chat (permission, credential and MCP login prompts) stay in the chat.

| Value | What happens |
|---|---|
| `"chat"` (default) | The full message goes to the private chat you last wrote from (Telegram or iMessage), as it always has. |
| `"app"` | The message goes to your conversation in the web UI and the iOS app, and your chat gets one fixed line ("Something new for you. Open the app to read it.") so your phone still rings. The line never contains the message. Several messages close together ring once: the first after about two seconds, then at most once a minute. |
| `"app-only"` | As `"app"`, without the line in your chat. |

- **Replies are not affected.** A turn answering a message you sent (from any channel, the web included) replies where it always did, and a `send_message` to you during that turn goes to your chat as before. A message you send while a routed turn is running waits for it and gets a reply turn of its own, in your chat, instead of joining it. `edit_message` and `unsend_message` without a match never pick the line. Group chats are not affected, nor is anything a group started (a group's scheduled job, a summoned group's turn). A `send_message` that names a channel explicitly (`imessage:<handle>`) goes there.
- **Pictures and files** still go to your chat as before, so nothing is held back; the text is in the app, and the pictures and files show there too.
- **Fallback.** While the web UI is not running (`web` off, or its server down), everything goes to your chat in full, exactly as with `"chat"`. A message whose text cannot be written to your conversation (a full disk) also goes to your chat in full, without the line. Whether the iOS app is paired cannot be seen from the Mac: with the web UI running, the conversation is where the message is, and the app or a browser shows it when opened.
- In the app and web UI they show with the channel "App"; a `send_message` and a notice also carry the "sent on its own" label, as a `send_message` always has.
- After you give a credential Tomo asked for in your chat, its answer comes back in that chat.
- The line is sent whether or not you have already read the message in the app.
- Tomo has no push notifications of its own: the ping in your chat is what makes your phone ring. With `"app-only"` nothing rings.

## Durable inbox

Every message Tomo accepts is written to the `inbox` table of `~/.tomo/data/tomo.db` (committed) before the channel is told it was received, and stays there until a turn has consumed it. (Before the database it was `data/inbox.jsonl`: imported once, then renamed `inbox.jsonl.migrated-<ts>`; `tomo db export inbox` writes it back for a rollback.) If the daemon crashes, is killed or restarts while messages are waiting behind a turn, the next start answers them, with a note to the model that they are late. Messages that pile up still coalesce into one turn, as they would have live.

- A redelivered message (same channel, chat and message id) is answered once.
- A turn that was already running when the daemon died is not re-run, because it may have called tools or sent part of a reply already. The session is told to check instead.
- A message older than `inboxReplayMaxAgeMinutes` (default `360`) is recorded in the transcript as not processed rather than answered late.
- Web UI requests, the group secret and attachment bytes are never written there; attachments are reloaded from their saved copies (`saveInboundImages` / `saveInboundFiles`), and one that was never saved is dropped with a note.

Set `"inbox": false` or `TOMO_INBOX=false` to turn it off. Waiting messages are then held in memory, and a graceful shutdown records them as not processed.

## Interrupted subagents

Each session's running subagents and background commands are mirrored to `~/.tomo/data/running-agents.json` (atomic write on every start and end), so a crash is covered as well as a restart. On the next start, every session that had some still running gets one `interrupted-agents` event listing their ids, descriptions, types and last activity. With `interruptedAgents.autoResume` on (the default), the event tells the model to resume each resumable subagent right away with `SendMessage` to its id, unless the owner has said not to, and to have it first check how far it got and which side effects already happened. Explore/Plan subagents and background commands cannot be resumed. The limit is enforced by a hook on `SendMessage`, whichever turn sends it: each resume of an interrupted subagent is counted in the same file before it is allowed (if the count cannot be written, the resume is refused), and after 3 the hook refuses further resumes. A subagent cut off again after 3 resumes is reported to the owner as failed. The count is cleared when the subagent ends on its own.

With `autoResume` off, nothing is resumed automatically: the model is told and decides, and can continue a subagent with `SendMessage` to its id.

```json
{ "interruptedAgents": { "enabled": true, "autoResume": false } }
```

Set `"interruptedAgents": false` (or `{ "enabled": false }`) or `TOMO_INTERRUPTED_AGENTS=false` to turn it all off; the file is then removed, so turning it back on starts clean.

## Sub-sessions

On by default (`"subsessions": { "enabled": false }` turns them off). The owner's own conversation gets `task_spawn`, `task_status`, `task_cancel`, `task_message`, `task_done`, `task_needs_owner` and `task_compact`: Tomo can hand a long task (a PR to write and see through review, a long investigation) to a separate session that works in the background, survives restarts, and reports back. Each runs under the key `task:<id>` (`s1`, `s2`, …); What it has to say to you (answers, news, questions) goes to the main conversation first, which decides whether, when and how to tell you (see `ownerMessages` below), and its report comes back to the main conversation too, which tells you the result and decides what to remember. Sub-sessions write memory only under `memory/projects/`, through the memory tools ([Memory writes](#memory-writes)); everything else goes in their report. With them on, the owner conversation's system prompt gets a short section on when to answer in the turn, when to use a subagent and when to start a sub-session.

```json
{ "subsessions": { "enabled": true, "maxRunning": 2, "maxOpen": 5, "maxContextTokens": null, "defaultModel": null,
  "mirror": "turn", "maxActiveHours": 24, "quotaPauseAtPct": 85,
  "idleCompact": { "enabled": true, "idleMinutes": 55, "minTokens": 150000 } } }
```

- `maxRunning`: tasks working on their own at once; more wait queued. The owner's message to a task is never queued; a note from the main session to a task waiting on something external waits for a slot like any autonomous start.
- `maxOpen`: tasks not yet finished, cancelled or failed; `task_spawn` refuses beyond it.
- `maxTurns`: **deprecated, ignored.** A task's turns are not capped: one turn runs until the model ends it (or it goes silent past `liveSessionTimeoutMs`). What stops a task that keeps going is checked between its turns: `maxActiveHours` and `quotaPauseAtPct` before a turn it gives itself, and the pauses after turns with no progress or failing turns. An old config that still sets it starts as before, with a warning in the log.
- `maxContextTokens`: a task's auto-compact window, in tokens (at least 100000). A task's conversation is compacted by the Agent SDK's own auto-compaction, never by Tomo for size; a value here is handed to it as `CLAUDE_CODE_AUTO_COMPACT_WINDOW` for task sessions only (the SDK caps it at the model's context window and compacts a little below it). Unset (the default) passes nothing: the SDK's default window (on current 1M models, compaction near 400K). After an automatic compaction the task's next turn starts with its task record, as after a `task_compact`.
- `idleCompact`: a task's prompt cache lasts an hour; a large task woken after that pays to read its whole conversation again. So when a task on this machine (not a cloud task) has been idle `idleMinutes` (default 55, more than 0 and under 60) since its last turn, with nothing running or owed, and that turn's context reading (never an estimate) was at least `minTokens` (default 150000), the conversation that started it (the main conversation, or the group) gets one note: the task's status, its size, how long it has been idle, about how many minutes its cache has left, and its last checkpoint or step. That conversation decides whether to compact it now, while the cache makes it cheap, with `task_compact` (only a `/compact`: the task is not woken and gets no message; refused for a task that is running, ended or in the cloud; its record keeps when, and the context before and after, which `task_status` shows). The note is for that conversation; you hear about it only if Tomo decides to tell you. One note per idle stretch: a new turn of the task starts the count again, and a task already compacted since its last turn gets none. A stretch already past the hour gets none either (after a restart, nothing is sent for old tasks), and an unread note whose cache has expired, or whose task has run since, is taken back. `"enabled": false` turns it off.
- `defaultModel`: model for a task that names none (unset follows `model`). Haiku is refused.
- `mirror`: how the main conversation follows what you and a task say to each other. `"turn"` (default): after you write to a task directly, the main conversation takes a short silent turn to read the exchange, so it can act on it (for example tell another task); what a task says on its own (you already read it) waits for the main conversation's next turn, and there is no silent turn while the quota pause is on (`quotaPauseAtPct`). `"note"`: it reads the exchange only on its next turn. Either way it is shown each exchange once and sends nothing by itself. A silent turn costs a little (it reuses the conversation's prompt cache); switch to `"note"` if that adds up.
- `ownerMessages`: where a task's `task_reply` and `task_ask` go. There is one way now, `"via-main"` (the default, and the only value that still means anything): to the conversation that started the task (the main conversation, or the group that started it: a group's task never reaches your DM), as a note plus a short silent turn there, which passes it on to you, holds it, or folds it into other news. A question is put to you by the main conversation, and your answer goes back to the task with `task_message`, which ends its wait. When you write to a task in the web Tasks panel, its answer stays in that panel (the main conversation still sees the exchange, as `mirror` says). The harness's own notices about a task (paused: no progress, failing turns, stopped, the `maxActiveHours` cap, the quota; gave up; a dropped check-back) and about the sub-session list itself (unreadable, restored from its backup, waiting for `/s trust`) go the same way, with why it stopped and, for failing turns, the failure category (a refusal such as `reasoning_extraction`, an API error such as `invalid_request`), so the main conversation can tell a task worth resuming from one to start over. Only when the session registry can't be read does a notice still go straight to your DM (the main conversation could not load its own history then either), and a note that can't be saved falls back to your chat rather than being lost. A note is kept on disk until a turn has read it, also across a restart. `"direct"`, which sent each one straight to your chat with an `[s1 · title]` prefix, is gone: a config that still says `"direct"` starts normally, runs as `"via-main"`, and logs one warning at start naming the setting. A question a task asked you that way and you never answered must now be answered in the main conversation (or with `/s s3 <answer>`): replying to the old message in your chat no longer reaches the task.
- `quotaPauseAtPct`: a task's own turns (and the mirror's silent turns) pause, and you are told once which window and how full, while this share (0–100, default 85) or more of the fuller usage window is used: the 5-hour window or this week's (all models), whichever is higher. An account whose usage shows no 5-hour window is gated on the week alone. Before a task's own turn, when the last usage reading is over 30 minutes old (nobody opened `/usage` or the web usage card), Tomo takes one and waits up to 15 seconds for it (at most one every 30 minutes, so a failing read costs that wait once); the gate then decides on the newest reading it has, and a window with no reading keeps the last known one. With API-key auth the gate holds nothing. A reading older than 6 hours does not count (it may be from an earlier login): with none newer, or none at all, tasks are not held, and the log says so once. A usage read that gets no answer in 60 seconds counts as failed. A message from you to the task always goes through. To let a paused task go on, tell Tomo in the main conversation (it lifts the pause with `task_message`; the task's record says the main session lifted it) or write to the task yourself (`/s s3 …`). Either way the task is then not paused for usage again until the window that paused it resets (or the task finishes; for an hour from your go-ahead when the reset time is not known): the go-ahead is not used up by one turn. Left alone, a task paused with the window's reset time known goes on by itself a minute after that reset (no go-ahead: it pauses again if usage is still high); without a reset time it waits for a word.
- `maxActiveHours`: a task that has been working on its own this many hours (active time, counted since your last message to it) pauses and tells you; your next message to it, or Tomo lifting the pause when you tell it to in the main conversation, gives it another stretch. `0`: no cap.

Who can end a wait: a pause the harness made at a limit (usage, `maxActiveHours`, no progress, failing turns) is lifted by you or by the main conversation on your behalf. A question a task asked you (`task_ask`), a task you stopped yourself, and one that restarted Tomo go on only with your own words: a message to the task, or your message passed on by the main conversation as you wrote it.

A task is its own card: the web UI's Tasks rail and `/s` show where it stands, and nothing is added to your todo list. A task whose report needs you to do something (review and merge a PR, make a choice) says so when it finishes: it shows as **Needs you**, with what it asks, and is not archived until you have done it. Writing to the task counts as having dealt with it (from the web UI, the iOS app or `/s s3 …`, or your message passed on by the main conversation): it leaves **Needs you**, and the task, or the main conversation (`task_needs_owner`), puts it back if something is still yours to do. Or tell Tomo it is done (`task_done`), or send `/s s3 done` from your DM (`/s s3` shows it with the report number, `/s s3 done 2`, which clears only that report's ask; a bare `done` means report 1). A report that needs nothing from you just finishes. (An older config's `subsessions.todos` is ignored.)

A task runs unattended, so it gets fewer tools than the main conversation: no external MCP servers (neither `mcpServers` nor any a plugin or a settings file brings) and no claude.ai connectors (Gmail, Calendar, Drive…), only Tomo's own tools plus the built-in ones. Its own turns also pause (and you are told once, with the window and its share) while `quotaPauseAtPct` (85%) or more of the 5-hour or the weekly (all models) usage window is used, whichever is fuller, as last recorded in `~/.tomo/data/usage/limits.ndjson`; if that can't be read, they run. A message from you to the task always goes through.

You can also talk to a task yourself, from your own DM (Telegram or iMessage):

- `/s` lists your tasks; `/s s3` shows one.
- `/s s3 <message>` sends it a message (it wakes a task that is waiting for you).
- `/s s3 stop` cancels it, `/s s3 start` starts a queued one now even past `maxRunning`, `/s s3 model <opus|sonnet|fable>` changes its model from its next turn, `/s s3 done` says you have done what its report asked of you.

Only an exact `stop`, `start`, `done` or `model <name>` is a command; `/s s3 stop the deploy` is a message.

State lives in Tomo's database (`~/.tomo/data/tomo.db`, tables `subsessions` and `subsessions_state`; `tomo db dump subsessions` prints it). A `subsessions.json` in `data/` (left by a development build from before 0.16, or by `tomo db export subsessions` in 0.16 and 0.17, which no longer exists) is not imported: Tomo logs a warning at start and leaves the file alone. If the table cannot be read at start, sub-sessions stay off until it is repaired and nothing is unlinked or cancelled. What the service keeps true about a task's state, and which test checks each rule, is in [subsessions-invariants.md](subsessions-invariants.md).

### Cloud tasks (Claude Managed Agents)

Off by default. With it on, a task can run in Anthropic's cloud instead of on this machine: [Claude Managed Agents](https://platform.claude.com/docs/en/managed-agents/overview) (beta) hosts its agent loop and a fresh Linux sandbox with internet access. It is billed to the API account (for a Max or Ultra subscriber, the API credits that come with the plan are a natural monthly cap), not to the subscription's usage windows.

```json
{ "managedAgents": { "enabled": false, "credentialName": "anthropic-managed-agents-key", "defaultModel": "claude-opus-5-5",
  "perTaskBudgetUsd": 5, "baseUrl": "https://api.anthropic.com" } }
```

- `enabled`: lets `task_spawn` take `backend: "managed"`. By convention Tomo uses it only when you ask for a cloud task yourself (the tool's description says so; nothing checks your words).
- `credentialName`: the keychain item holding the Anthropic API key (stored with `request_credential`, service `tomo-credential-broker`). **Never put this key in `ANTHROPIC_API_KEY`**: an API key in Tomo's environment takes over every local session, which would then bill the API too. Tomo reads it from the keychain for the cloud client alone.
- `defaultModel`: model for a cloud task that names none.
- `perTaskBudgetUsd`: each cloud task's spend cap, at list price (tokens, web searches, and $0.08 per session-hour of running time). At the cap the task always stops and tells you first. Only your own word after that lets it go on (`/s s3 …`, or your message passed on by the main conversation as you wrote it); each go-ahead raises the cap by this much again. A message you wrote before the stop doesn't count as one: it is kept and goes to the task with your go-ahead. The main conversation can't raise it for you. `task_spawn` can set a lower cap (`budget_usd`), never a higher one.
- `baseUrl`: the API endpoint (the environment's `ANTHROPIC_BASE_URL` is not used for cloud tasks).

What a cloud task gets: the brief, the owner's quoted words, the `task_*` tools (text only, no attachments), and the sandbox's own tools (shell, files, web search and fetch). It has none of your files, memory, accounts or keys, and can't schedule check-backs. The brief leaves this machine and is kept on Anthropic's servers until the task ends, so `task_spawn` refuses one that holds a stored credential or anything shaped like a well-known secret. Later messages to the task, yours or the main conversation's, are refused the same way. The remote session (its history and sandbox) is deleted when the task is cancelled, fails, or is archived (a week after it finished); a finished task keeps its session until then so you can still write to it. Tomo is the client throughout: it follows the session's event stream and runs the `task_*` calls itself; nothing listens for inbound connections. After a restart it picks the remote session up where it is, without sending anything twice. Cloud tasks count toward `subsessions.maxRunning` and `maxOpen` like any other, and the subscription's quota pause does not apply to them.

#### Repositories for cloud tasks

A cloud task can work on a GitHub repository, read-only or with permission to publish its changes as a branch and a pull request. List each repository it may use:

```json
{ "managedAgents": { "repos": {
  "owner/docs-site": { "access": "read" },
  "owner/tomo-managed-test": { "access": "write" }
} } }
```

- Keys are `owner/name`, in any case. Repositories that aren't listed are refused.
- `access`: `"read"` (the default) only clones the repository. `"write"` also lets Tomo commit the task's changes to the task's own branch and open a pull request from it.
- `readCredential` / `writeCredential`: the keychain items holding the repository's tokens. The defaults are `github-<owner>-<name>-read` and `github-<owner>-<name>-write`, lower-cased, e.g. `github-owner-docs-site-read`.

**Two tokens.** Every listed repository needs a read-only token. A `"write"` repository needs a second, read-and-write token as well. Store each with `request_credential` under its credential name. Create them at GitHub → Settings → Developer settings → Fine-grained tokens, with Repository access set to **Only select repositories** and this one repository selected:

| Token | Name | Permissions | Where it goes |
| --- | --- | --- | --- |
| read-only | `github-<owner>-<name>-read` | Contents: **Read-only**, nothing else | Anthropic's git proxy, which clones the repository into the sandbox |
| read-and-write (`"write"` only) | `github-<owner>-<name>-write` | Contents: **Read and write**, Pull requests: **Read and write** | Stays on this machine, for `push_branch` and `open_pr` |

Set them to expire in 30 to 90 days, and store a new token under the same name when one runs out.

**What a write task can change: its own branch, nothing else.** The sandbox only ever has the read-only token, so `git push` from it fails. The task publishes through two tools that Tomo runs on this machine with the read-and-write token:

- `push_branch(message, files)` takes the whole new content of each changed file (or `delete: true`) and makes one commit on the task's own branch, `tomo/<task id>-<slug of its title>`. The branch starts from the commit the sandbox was checked out at. Tomo writes no other branch. It leaves this one alone if someone else has moved it or made it the default branch. Only regular files are written: a file keeps its executable bit unless the call says otherwise, and symbolic links and submodules are refused. Each call is limited to 200 files, 2 MB in total and 1 MB per file, and refuses anything over that with a clear error.
- `open_pr(title, body, base?)` opens a pull request from that branch, only while it is at the task's own commit (into the branch the task started from, unless told otherwise). It never merges. A repeated call returns the pull request that is already open.

The default branch and every other branch stay out of reach, whatever the repository's protection settings are. (Tomo checks that the task's branch hasn't been made the default branch right before each write; GitHub can't make the check and the write one step, so a change of default branch in the same second could still slip between them.)

`task_spawn` takes `repo` (`owner/name`) and optionally `branch` (the branch to start from; the default is the repository's default branch). It checks the following before the task starts, and says what to fix when one fails:

- the repository is on the list;
- the read-only token is in the keychain, can see the repository, and **can't push**. Tomo finds this out without writing anything.
- the branch exists. Its current commit is where the task starts.
- for `"write"`, the read-and-write token is in the keychain and can push.

When the session is created, Tomo checks the entry and the read-only token again, in case either was replaced since the spawn.

Neither token reaches the sandbox, the brief, the prompt, a tool result, a log line or Tomo's environment. Only the read-only token leaves this machine, and only inside the session's [`github_repository`](https://platform.claude.com/docs/en/managed-agents/github) resource. When the task finishes, Tomo adds to its report the task's branch and last commit, and its pull request links.

### Agent CLI tasks (other vendors' subscriptions, over ACP)

Off by default. With it on, a task can run in another vendor's own, unmodified agent CLI on this machine instead of a Claude session, on your subscription with that vendor. Tomo talks to the CLI over the [Agent Client Protocol](https://agentclientprotocol.com/) (v1, stdio) and never touches its login: the CLI signs in and sends its own requests. Two are set up: Codex (OpenAI's Codex CLI, through the `codex-acp` adapter) and Antigravity (Google's CLI, `agy acp`, read-only).

```json
{ "acp": {
  "enabled": true,
  "roots": ["~/Developer"],
  "agents": { "codex": {
    "command": "/opt/tools/codex-acp/node_modules/.bin/codex-acp",
    "env": { "CODEX_PATH": "/path/to/codex" }
  }, "antigravity": { "command": "/opt/tools/antigravity-cli/1.5.32/agy" } }
} }
```

- `enabled`: lets `task_spawn` take `backend: "acp"` with `agent` (a name under `agents`). By convention Tomo starts one only when you ask for that agent yourself (the tool's description says so; nothing checks your words), and only from your own conversation: never for a group, and a task a group started can't use it.
- `roots`: directories a task's `cwd` may be in (it must exist; its real path must be inside one of these). With `roots` empty, a `cwd` is refused, as is one inside `<workspace>/tmp/tasks/`. A task spawned without `cwd` works in a scratch directory of its own, `<workspace>/tmp/tasks/<id>/`, which Tomo deletes when the task is archived or forgotten, once its agent has stopped (a `cwd` you gave is never deleted).
- `agents.<name>`: `command` (the adapter's executable; a bare name is looked up on `PATH`), `args`, `env`, `label` (shown in the web UI), `sessionOptions` (the ACP session options pinned on every session). The built-in `codex` entry is merged under yours: label `Codex`, `sessionOptions: { "mode": "workspace-write" }`, and `INITIAL_AGENT_MODE=workspace-write`. An agent with no pinned options, or a Codex agent pinned to a mode other than `read-only` or `workspace-write`, is left out with a config issue. The built-in `antigravity` entry needs only `command`; its `args` and `sessionOptions.mode` can't be changed, nor the CLI's own variables set except the built-in `AGY_CLI_DISABLE_AUTO_UPDATE` (a config issue otherwise, and the entry is left out). Of Tomo's own environment it gets only the basics (`PATH`, `HOME`, locale, proxy and certificate settings), not the tokens that may be there.

**Installing codex-acp.** Install a pinned version of [`@agentclientprotocol/codex-acp`](https://github.com/agentclientprotocol/codex-acp) in a directory of its own, not globally and not into Tomo, and point `command` at it:

```bash
mkdir -p /opt/tools/codex-acp && cd /opt/tools/codex-acp
npm init -y && npm install --save-exact @agentclientprotocol/codex-acp@2.14.0
```

Don't use `npx -y`: that would fetch and run whatever version is newest each time a task starts. The adapter runs the Codex CLI it bundles; set `CODEX_PATH` in `env` to use the `codex` you already have instead. Sign in once in a terminal (`codex login`); the adapter reuses that login, and Tomo never logs in for it (a task that finds it signed out fails and says so).

**Installing the Antigravity CLI.** It is one executable (the desktop app does not contain it). Google's installer puts the newest version in `~/.local/bin` and edits your shell profile; to keep one version in a directory of its own instead, download the archive its manifest names, check it and unpack it:

```bash
curl -fsSL https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json  # version, url, sha512
mkdir -p /opt/tools/antigravity-cli/1.5.32 && cd /opt/tools/antigravity-cli/1.5.32
curl -fsSL -o agy.tar.gz <url> && shasum -a 512 agy.tar.gz   # must equal sha512
tar -xzf agy.tar.gz antigravity && mv antigravity agy && rm agy.tar.gz
```

Then sign in yourself, in a terminal: `agy login` (the browser opens), and check with `agy login --status`. A sign-in made in the Antigravity app counts too. The CLI keeps it in the system keychain; Tomo never reads it. The CLI replaces its own executable in the background; Tomo turns that off for the processes it starts, so run `agy` elsewhere with `AGY_CLI_DISABLE_AUTO_UPDATE=true` as well if you want the version to stay.

By default Google may use your conversations to improve its products, reviewers included ([terms](https://antigravity.google/terms)). To turn that off: **Enable Telemetry** in `/config` of an interactive `agy`, or Settings > Account in the app. The choice is kept with your account. Tomo passes `--disable-telemetry` as well, but do not count on it for that.

**Read-only tasks and code review.** `task_spawn` takes `read_only: true`: the task reads `cwd` and can't write to it. Codex is then pinned to its `read-only` mode. Antigravity's tasks are always read-only. For a review, make a worktree of the branch inside one of `roots`, give it as `cwd` (the top of the checkout, not a subdirectory: `git diff` needs its `.git`), and name the base in the brief, e.g. "review `git diff origin/main...HEAD`". Fetch first: the task has no network.

**How it is fenced.** None of Tomo's hooks (memory guard, group privacy, the Bash sandbox) reach another vendor's CLI, so:

- **The sandbox mode is pinned.** After every new or resumed session Tomo sets each `sessionOptions` entry and checks what the agent reports; if one did not take, nothing is sent and the turn fails. (Codex's own default mode lets its reviewer approve a step outside the sandbox without asking, and a resumed session falls back to it.)
- **Permission requests are refused,** except a call to one of the task's own `task_*` tools on the MCP server Tomo passed that session (its name has a random part, fresh each time the CLI starts, so no server of the CLI's own configuration can pass for it). Approving a request lets that step run outside the sandbox, so Tomo never does; each refusal is noted on the task. Codex and Antigravity end their turn on a refusal; the next turn tells it what was refused.
- **Antigravity gets more than that,** because its settings and the repository can each get round its sandbox:
  - Its sandbox (`--sandbox`) is on. Its shell commands can read only the system, common tool caches, the task's `cwd` and (for a worktree) the main repository's `.git`; they can write only to temporary directories, caches and a few other folders its sandbox leaves open, and have no network.
  - It does not see your own Antigravity settings, rules, hooks, MCP servers or conversations: each task has a directory of its own, `~/.tomo/data/acp/<id>/`, with settings Tomo writes before every start. (An `allow` rule of yours for a command would let it run outside the sandbox unasked.) The directory is deleted with the task and is not in backups.
  - Its session is opened in an empty directory, not in `cwd`: the CLI runs the hooks and MCP servers a repository defines in `.agents/`, outside the sandbox and without asking.
  - Every time the CLI starts, before anything of the task is sent, it has to run one command whose every file step its sandbox must refuse, and Tomo reads what the tool printed. If that can't be confirmed (no working sandbox, a changed CLI), nothing is sent and the turn fails. This is a short extra turn on your quota.
- Interrupting a turn (a message sent with interrupt), stopping a task, or Tomo shutting down ends the CLI's whole process group, so no command it started keeps running (Antigravity runs its commands in groups of their own and ends them itself when asked to; only if it hangs or crashes can one be left, still in its sandbox); the next turn starts the CLI again and resumes the session. A daemon shutdown leaves the task to resume at startup; an owner's stop does not.
- Each ACP setup request has a one-minute deadline. A prompt gets the same inactivity limit as a local turn (`liveSessionTimeoutMs`, default 10 minutes). Text, advancing tool status, or new text output from a running tool renews it. Heartbeats and unchanged output snapshots do not. A timeout or broken pipe ends the process group and counts as a failed turn, keeping the input for the normal retry or pause.

What a task gets: the brief, your quoted words, the `task_*` tools (through `tomo task-bridge`, a small MCP server the CLI starts; the calls run in Tomo), and the CLI's own tools. It has none of Tomo's memory and can't schedule check-backs. The brief and every later message go to that vendor, so they get the same secret check as a cloud task's. Its model is the agent's own: `task_spawn`'s `model` takes that vendor's id (e.g. `gpt-6-luna`, `gemini-4-carbon`; one the agent refuses is noted on the task, which then runs on the agent's default); without one, the agent's default. It doesn't count against the Claude quota pause, and Tomo can't see its quota with that vendor: the web UI shows "quota unknown". Running out shows up as failing turns, which pause the task as usual. What the CLI can read and write is in [permissions-and-privacy.md](permissions-and-privacy.md#agent-cli-tasks).

## Other agent runtimes (`runtimes`)

Off by default. With it on, your own DM session, and the sub-sessions you start from it, can run on a model of another provider through OpenCode, an optional runtime you install with `tomo runtime install opencode`; with `groups` on as well, so can group chats. Every other session stays on Claude.

```json
{ "runtimes": { "opencode": { "enabled": false, "models": [], "groups": false } } }
```

- `enabled`: with it off (or the block absent) nothing changes: every session runs on Claude, and a `provider/model` id anywhere in the config is ignored with the startup warning described under [Environment variables](#environment-variables).
- `models`: the `provider/model` ids (`openai/gpt-6.1-sol`, optionally `#variant`) that may be named, exactly as written here. Each entry must be such an id; otherwise the whole list is refused (a startup error) and no model is offered.
- `groups`: off by default. With it on (and `enabled` on), a group chat can be put on a listed model, and a group you `/summon` into your DM session is answered there while that session is on one. With it off, nothing about groups changes: they run on Claude, and the `/summon` rule below holds. See [Group chats on OpenCode](#group-chats-on-opencode-groups).

With it on, a listed id is kept in two places: as `sessionModelOverrides` for the owner's own key (`dm:<owner>`) and, with `groups` on, for a group's key; and as `subsessions.defaultModel`. It is still ignored, with the same warning, as the default `model`, as `lcm.forceCompactModel`, and as an override on any other session. A sub-session does not run on such a model yet: one that names it runs on the default model and the log says so once.

Your own DM session runs on OpenCode while its model is a listed id: set it with `/model <provider/model>` in your private DM (or the model picker of the web UI), and go back with `/model <a Claude model>`. Each side keeps its own conversation: switching back resumes the Claude conversation where you left it, and switching again resumes the OpenCode one. Tomo's replies, memory tools and file guards are the same on both.

What an OpenCode session does not have in this version: skills, plugins, external MCP servers and connectors, subagents and background tasks, steering a running turn (a message sent meanwhile waits for the next turn), `/rewind`, and the live tool activity of the web UI. Its context is managed by Tomo, not by OpenCode (whose own compaction is off): `lcm_rollup` and `lcm_prune` work as on Claude and the same context nudges ask for them, the model is sent summary blocks in place of what they cover while the stored conversation stays whole, and a request the provider refuses as too long is compacted with a summary written by the session's own model, after which the turn goes on. Tomo's record of this is in `~/.tomo/data/opencode/context`; if a record there is damaged, Tomo tells you, moves it aside (`.broken-<time>`) and goes on with the full conversation; one that cannot be read at all (a file-system error) is left as it is, Tomo tells you, and goes on with the summaries it last read until the file can be read again. A task (sub-session) on an OpenCode model gets the same summaries and overflow compaction, without the nudges; a stretch it could not summarize stays in its conversation as it was. The hourly rollup reminders and the `tomo lcm` commands do not cover OpenCode conversations yet. Without `groups`, `/summon` is refused while your session is on an OpenCode model, and switching to one is refused while a summon is active: switch to a Claude model first.

A sub-session you start from your own DM runs on OpenCode when its model is a listed id (`task_spawn` with that `model`, or `subsessions.defaultModel`). It has the same tools, prompt and file guards as one on Claude, with what an OpenCode session lacks (above); it is not held by the Claude quota pause, and `task_compact` does not apply to it (OpenCode compacts it). A group's sub-session cannot be started on such a model; one whose model resolves to one anyway (`subsessions.defaultModel`) runs on Claude on the default `model`. A sub-session is not started on such a model (named, or through `subsessions.defaultModel`) when the runtime was not loaded when Tomo started, nor on an id with a `#variant`. If you turn the runtime off, a sub-session that never finished a turn runs on the default `model`; one whose turns ran on OpenCode cannot carry its conversation to Claude and ends as failed at the next start, as any sub-session whose conversation is gone does. Likewise, a sub-session whose OpenCode conversation is no longer in OpenCode's database after it finished a turn ends as failed; it is not started over without its history.

If the runtime is not installed (or does not start), a turn on such a model is answered with an error that says so, and nothing runs: Tomo does not fall back to Claude on its own. Install it and restart Tomo (`tomo restart`: the runtime is loaded only when Tomo starts, so the same goes for turning `enabled` on), or switch back with `/model`. Its packages are in `~/.tomo/data/opencode/runtime`, and its own data (conversations, sign-ins) in `~/.tomo/data/opencode/state`; sign-in to a provider is not set up by Tomo yet.

### Group chats on OpenCode (`groups`)

With `runtimes.opencode.groups` on, a group chat runs on OpenCode while its model is a listed id. Only you choose that: send `/model <provider/model>` in the group (anyone else's `/model` is refused there, as always), and `/model <a Claude model>` to go back; the group keeps a conversation on each side, as your DM does. A group's sub-sessions still run on Claude. A group you `/summon` into your DM session is answered by that session on OpenCode when it is on a listed model: its turns get the [shared prompt](permissions-and-privacy.md#private-memory-and-group-turns), picked for each model call, with no reload.

A group's turn on OpenCode is held to the same rules as on Claude: the same file guards decide each tool call (so `memory/private/`, other groups' folders and Tomo's state stay closed), and its shell runs in the same macOS sandbox (on any other system a group's shell is refused there, as it is withheld on Claude). Differences, and what is accepted, are in [permissions-and-privacy.md](permissions-and-privacy.md#group-chats-on-opencode). Turn `groups` off and restart (or switch the group back with `/model`) to go back: with it off, a group's override naming such a model is ignored with the startup warning, and the group runs on Claude.

## Context management (LCM)

Instead of lossy auto-compaction, long conversations are rolled up into hierarchical summary blocks (daily → weekly → monthly → yearly), so old context degrades gracefully rather than disappearing. Anything compacted out stays searchable with the `recall_conversation` tool.

The `lcm` block controls the housekeeping nudges: at `nudgeAtPct` context usage (default 70%) Tomo is prompted to prune bulky tool results or run a rollup, re-arming once usage drops below `nudgeResetPct`; at `blockSpawnAtPct` (default 80, never below `nudgeAtPct`; `0` or `100` turns it off) a session may not start a new background subagent until it is compacted — a compact waits for running background tasks, so a stream of new ones would hold it off indefinitely. Running agents, `SendMessage` to them and foreground subagents are unaffected, and the block lifts as soon as usage is back under the threshold. At `forceCompactAtPct` (default 95, never below `blockSpawnAtPct`; `0` or `100` turns it off), or when a turn ends on "Prompt is too long", Tomo stops waiting for the session to clean up after itself and compacts it on its own: it stops the session's background work (recorded and resumed afterwards, as after a restart), prunes tool results, and if that is not enough summarizes the oldest days with a separate call to `forceCompactModel` (default `"sonnet"`) that sees only those days — archiving them with a one-line placeholder if the summary fails (still searchable). The session gets a note of what was done, and you get one message (for a group, only its name). `groupCompactStyle` chooses hierarchical rollups (`"lcm"`, default) or SDK auto-compact (`"sdk"`) for group chats. `tomo lcm` has the manual tools ([commands.md](commands.md#cli)).

What compaction moves out of a session is appended to `data/sessions/_archive_<sdkSessionId>.jsonl`, which `recall_conversation` searches. Screenshots and photos make up a large share of those files, and recall only ever reads their text, so once a day Tomo blanks the base64 bytes of every image in archives not written for `archiveImageStripDays` days (default 14; `0` turns it off). The image block stays in place with `"data": ""` and `"tomo_stripped": true`; text is untouched, and archives of linked sessions (and of unlinked ones not yet expired) are never touched. The originals of images you sent are still in `memory/incoming-images/`. `tomo sessions strip-images --dry-run` shows what it would save (a real run from the CLI needs Tomo stopped: only the daemon knows which sessions it holds live).

## Logging and observability

- Structured logs via [pino](https://github.com/pinojs/pino) in `~/.tomo/logs/tomo.log` (`tomo logs`, `tomo logs -f`): tool call summaries, token usage and cost per message, context window tracking.
- The log is rotated by size: at `logs.maxSizeMB` (default 50) `tomo.log` becomes `tomo.log.1` (kept plain, so `tail` / `grep` on it still work) and older files are gzipped (`tomo.log.2.gz` …), `logs.keep` files in all (default 5). Search everything with `zgrep PATTERN ~/.tomo/logs/tomo.log*`. `/cost` and `tomo watch` read costs from the usage ledger, never from the log.
- Disk space: `diskGuard` watches free space on the disk holding `~/.tomo` (or `diskGuard.path`) every `checkMinutes` (default 5). Under `lowFreeGB` (default 8) it warns in the log and `tomo status`, and `tomo backup create` onto that disk refuses unless `--force`; under `criticalFreeGB` (default 3) it also messages you once (again only after the disk has been back above `lowFreeGB`) and the archive image strip waits. `"diskGuard": { "enabled": false }` turns it off.
- `tomo watch` opens a live terminal view of the running daemon (activity feed, vitals sidebar, chat line, log tail) over `~/.tomo/watch.sock`.
- `"metrics": { "enabled": true }` serves Prometheus metrics on `http://127.0.0.1:9464/metrics` (`metrics.port` to change it) and writes an NDJSON activity log to `~/.tomo/logs/activity.ndjson` (`metrics.activityLog`, default `true`; `metrics.includeMessageText`, default `true` — turn it off if the log leaves this machine). A ready-made Grafana / Prometheus / Loki stack is in [`contrib/observability/`](../contrib/observability/README.md).
- Cost and usage: `/cost` and `/usage` in chat; per-turn history is kept in `~/.tomo/data/usage/` and shown in the web UI's Study.

## Files on disk

```
~/.tomo/
  config.json                 # Owner, channels, model, settings (0600)
  tomo.pid                    # PID file (when running)
  tomo.lock                   # Held by the daemon, and by `tomo db repair|export` / `tomo backup restore`, so they never overlap
  web-token, web-access.log   # Web UI token and private access link
  workspace/
    SOUL.md                   # Personality and values
    AGENT.md                  # Operating rules
    IDENTITY.md               # Name and quirks
    CONTINUITY.md             # Standing instructions for continuity heartbeats
    memory/                   # Persistent memory (MEMORY.md, private/MEMORY.md, topic files)
      people/                 # People registry (private records under memory/private/people/)
      private/                # DM-only memory, never visible to groups
    home/                     # Tomo's 3D home scene (drawn by the web UI)
    shelf/                    # The Shelf: what Tomo made for you, one file each, in one level of folders at most (web and iOS Shelf tab; groups can't read or write it)
    secrets/                  # Harness-managed credentials (e.g. MCP OAuth tokens, mode 0600)
    .claude/skills/           # Agent skills
  data/
    tomo.db                   # SQLite database (+ -wal/-shm): pending prompt notes, scheduled tasks (cron_jobs), sub-session tasks, the durable inbox. `tomo db check|dump|export`
    cron/jobs.json            # Placeholder only: the old jobs file, imported into tomo.db (renamed .migrated-<ts>)
    todos/                    # Todo store (todos.json + done.ndjson)
    sessions/                 # Transcript logs and session registry
    inbox.jsonl.migrated-<ts> # The old durable inbox log, kept after its import into tomo.db
    running-agents.json       # Subagents running right now (for crash recovery)
    subsessions.json          # Placeholder an earlier version left (the sub-session tasks are in tomo.db); ignored
    permissions/              # Group permission request log
    pet.json                  # Virtual pet state
    summons.json              # Active group summons
    startup.json              # How the last start went: each channel up or down and why (read by `tomo start` / `tomo status`)
    usage/YYYY-MM.ndjson      # Usage ledger: estimated cost and tokens per turn, per model
    usage/backfill.ndjson     # History from before the ledger started (written by 0.17 and older)
  logs/
    tomo.log                  # Daemon logs (size-rotated: tomo.log.1, tomo.log.2.gz, …)
    activity.ndjson           # Activity log (with metrics enabled)
```

Back it all up with `tomo backup`. The backup takes a consistent snapshot of `tomo.db` (`VACUUM INTO`) rather than copying the live file, and a restore checks it before swapping anything in. `data/opencode/` (the optional OpenCode runtime and its ChatGPT sign-in) is left out of a backup, and a restore keeps the one already on the machine (a copy inside a backup is not restored, and the restore says so). On a new machine, run `tomo runtime install opencode` and `tomo login openai` again after restoring. Backups go to `~/Backups/tomo` (seven days are kept; `TOMO_BACKUP_RETENTION_DAYS` to change it). To keep them off the system disk, set `"backup": { "dir": "/Volumes/External/tomo-backups" }` (absolute or `~/`; no `$VARIABLES`): `create`, `list`, pruning and `restore` all use it. Point it at a folder on the disk, not at the disk's mount point itself, and create the folder once yourself. A configured directory is never created and never falls back to the default: if it is missing (say, its disk is not mounted), is a mount point, is not a writable directory, sits inside `~/.tomo` or the workspace, or the setting (or `config.json` itself) is invalid, `tomo backup` exits with an error naming it. Keep `data/` on a local disk: SQLite's WAL mode does not work on network or cloud-synced folders. If `tomo.db` ever fails its startup check, Tomo leaves it untouched, keeps notes in memory and tells you; `tomo stop && tomo db repair && tomo start` copies it aside and starts a fresh one.
