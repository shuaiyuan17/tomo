# Configuration

Run `tomo config` for interactive setup, or edit `~/.tomo/config.json` directly. Config is validated at startup: an invalid entry refuses daemon start with a message naming it (`tomo config` still runs, so you can repair it). A top-level key Tomo does not read (a misspelling, a setting it no longer has) is ignored with a startup warning, also shown by `tomo doctor`. Tomo writes `config.json` and `config.json.bak` with owner-only (`0600`) permissions; `/restore` in chat rolls back to the backup.

- [Example `config.json`](#example-configjson)
- [Authentication](#authentication)
- [iMessage](#imessage)
- [Environment variables](#environment-variables)
- [External MCP servers](#external-mcp-servers)
- [Installing skills](#installing-skills)
- [Claude Code plugins](#claude-code-plugins)
- [Memory writes](#memory-writes)
- [Continuity heartbeats](#continuity-heartbeats)
- [Voice messages](#voice-messages)
- [Steering](#steering)
- [Proactive messages](#proactive-messages)
- [Durable inbox](#durable-inbox)
- [Interrupted subagents](#interrupted-subagents)
- [Sub-sessions](#sub-sessions)
- [Other agent runtimes (`runtimes`)](#other-agent-runtimes-runtimes)
- [Context management (LCM)](#context-management-lcm)
- [Logging and observability](#logging-and-observability)
- [Files on disk](#files-on-disk)

Security-related settings (`groupPolicies`, `groupSandbox`, `credentialBroker`, `agentProfiles`) are in [Permissions and privacy](permissions-and-privacy.md); web UI settings in [web-ui.md](web-ui.md), where the everyday ones can be changed, or ask Tomo to change them; todo limits in [todos.md](todos.md#limits).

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
  "model": "claude-opus-5-6",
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

- By default Claude models use your Claude subscription login, through the Claude Code binary bundled with the Agent SDK (no separate `claude` install; on an Apple silicon Mac without that binary, Tomo downloads the same version from npm once, about 160 MB, and runs it only if its sha512 and Anthropic's signature check out): `tomo init` offers to log in, `/login` from your owner DM refreshes it.
- For Anthropic API billing: `tomo config` → **Anthropic authentication**, enter an API key. The method is stored under `auth`; the key goes only to direct Claude Agent SDK child processes. `ANTHROPIC_API_KEY` takes precedence over the saved setting.
- What the Claude CLI behind a conversation takes from Tomo's environment (the same for the memory check, the summarizer, the usage refresh and `/login`): never another API key or bearer token (`CLAUDE_API_KEY`, `ANTHROPIC_AUTH_TOKEN`), extra request headers (`ANTHROPIC_CUSTOM_HEADERS`), a base URL, sign-in address or local model socket (`ANTHROPIC_BASE_URL`, `CLAUDE_CODE_API_BASE_URL`, `ANTHROPIC_UNIX_SOCKET`), an inference gateway (`CLAUDE_CODE_USE_GATEWAY`), the address or token of one of the CLI's side services (remote control, artifacts, memory, plugins), or what a Claude Code session, runner or launcher passes to the programs it starts (remote-session tokens and ids, account ids), even when Tomo was started from one. Proxy and certificate settings (`HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`, `CLAUDE_CODE_CLIENT_CERT`) are passed on.
- Conversations on the default login do follow the variables that choose the CLI's login, account or provider when they are in Tomo's environment: a login token (`CLAUDE_CODE_OAUTH_TOKEN`) and a cloud provider (`CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX` and the like). Set there, they decide which account or provider those conversations use, past the Claude login. A subscription profile's conversations never take them (below). `tomo login` without `--profile` runs in your terminal, with that terminal's environment.

### Several Claude Code subscriptions (experimental)

With several Claude Code subscriptions of your own (two to eight), Tomo can spread conversations over them. **Off by default**; needs `experimental.subscriptionProfiles`. In `tomo config` choose **Anthropic authentication → Several Claude subscriptions** (turns the flag on), the number of accounts, then a private Claude Code directory for each, outside the workspace, temporary folders and backups you share. Setup links this workspace's session history into every profile so a conversation resumes with the same ID; if a directory already has different history for this workspace, choose a fresh one. Sign in to each through the bundled CLI, then restart:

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

- **One account per conversation.** A new conversation (owner chat, group, task) takes the account with the most room (the lower of its five-hour and weekly use) and stays on it, never moving as usage changes or another account recovers.
- **A full account is not swapped away by default.** Its turns report the limit until the window resets or you `/new` (assigned again). A new conversation is refused only when every account is full.
- **Unreadable usage never blocks work.** A failed or changed probe leaves a conversation where it is; for a new one, accounts with a readable reading come first.
- A turn that already produced output or ran tools is never replayed on another account.

`experimental.subscriptionFailover` (default `false`, read only with the profiles flag) also lets a conversation move to the account with the most room when its own is full and nothing runs in it, resuming the same conversation. Think first: Anthropic's terms allow one person several accounts, but running a conversation until one is full and continuing on the next is what most looks like limit evasion and risks the accounts; per-conversation assignment avoids it.

With several accounts:

- Claude.ai connectors (Gmail, Drive, …) belong to an account: after a failover a conversation's tools can change, and data fetched through one account's connectors stays in it under the other. Without failover a restart or `/new` can still assign a different account.
- Each conversation's account is in `profile-bindings.json` next to the database. If that is unreadable, or the account was removed or renamed in `auth.profiles`, a configured account adopts it (a warning is logged): with failover off, the one time it can move.
- Leaving the experiment (flag off, or one login) leaves conversations last run on a non-default account unresumable without `/new`.
- `/usage` in your owner conversation shows every profile's limits. Each profile keeps its own sign-in, and nothing in Tomo's environment chooses another account for it: a profile's conversations also leave out the Claude CLI's token, account, organization, federation and cloud-provider variables (`CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK` and the like), which your conversations on the default login still follow. An API key in the environment takes precedence; tasks sent through a gateway or to Codex keep their own routing.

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

Who is answered, and how a group is let in (the group secret, or an `allowlist` entry with the group's chat GUID): [channels.md](channels.md#imessage).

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
| `TOMO_LITELLM_BASE_URL`, `TOMO_LITELLM_API_KEY`, `TOMO_LITELLM_MODE` | **Ignored**: there is no LiteLLM gateway (nor a `litellm` config block); calls go directly to Anthropic. Setting one logs a startup warning (also in `tomo doctor`). A `model`, `sessionModelOverrides` entry, `subsessions.defaultModel` or `lcm.forceCompactModel` naming a `provider/model` (`chatgpt/gpt-5.5`) is ignored the same way and the default used (for what `runtimes` changes, see [there](#other-agent-runtimes-runtimes)) |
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
| `TOMO_LOCALE` | Language of Tomo's fixed text (config key `locale`, or `tomo config` → Language; `"en"` or `"zh-Hans"`; default unset): chat-command replies and notices to the owner (permission and credential requests, error, MCP, cron, pet, update), and the web UI's default language (a browser's own pick wins; unset, the browser's language decides). Model-facing text, logs and the CLI stay English |
| `TOMO_TAILSCALE_CLI` | The `tailscale` binary `tomo web --tailscale` and `tomo doctor` use, when it isn't on PATH, in Homebrew's or /usr/local/bin, or inside /Applications/Tailscale.app |
| `TOMO_CITY` | City for weather in continuity heartbeats and the web UI's Home sky, from wttr.in (config key `city`, default: unset) |
| `TOMO_LIVE_SESSION_TIMEOUT_MS` | Inactivity timeout for one turn (config key `liveSessionTimeoutMs`, default: `600000`, 10 minutes) |
| `TOMO_LIVE_SESSION_IDLE_TIMEOUT_MS` | Close a live session (its Claude Code child and MCP servers) after this long with nothing running; the next message resumes it from disk (config key `liveSessionIdleTimeoutMs`, default: `3600000`, 60 minutes; `0` keeps idle sessions forever) |
| `TOMO_METRICS` | Enable the metrics exporter and activity log (config key `metrics.enabled`, default: `false`) |
| `TOMO_METRICS_PORT` | Metrics port (config key `metrics.port`, default: `9464`) |
| `TOMO_LOAD_AWARE` | Background tasks give way to your own conversations when the machine is busy (default `true`). See [Sub-sessions](#sub-sessions), "Giving way" |
| `LOG_LEVEL` | Log level (default: `debug`) |

**`notifyOwnerOnSuppressedErrors`**: covers passive-group turns, group cron and background turns, and silent housekeeping and heartbeat turns on the owner's DM (an error already shown in a chat is not repeated). Reported in the owner's DM, never in the group. Each notice names the session, error kind, a one-line excerpt and a recovery hint (`/login` for auth failures); at most one per session and kind per 30 minutes, the next saying how many were folded in. `false`: log only.

**`showThinking`** (read at session start): off, thinking blocks are dropped (not delivered or recorded), and the model is told its message did not reach the user so it can write one as its reply, after its next tool call or in one follow-up turn if the turn ended; never on a sub-session, whose text is not delivered by design (`showThinking` in `defaults/skills/system/CONFIG.md`).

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

- `type: "http"` (streamable HTTP), `type: "sse"`, or no `type` for stdio (an entry with a `url` and no `type` is `http`, as Claude Desktop, Cursor and Claude Code read it). `"enabled": false` keeps an entry without loading it.
- Environment variables in `url`, `headers`, `env` and `args` are expanded at runtime. One not set in Tomo's environment expands to an empty string, with a startup warning naming it (listed by `tomo start` / `tomo status` / `tomo doctor`). Under autostart (launchd) your shell's variables are not set: write the value into `config.json` (`0600`).
- Top-level `mcpAllowedTools` (e.g. `["mcp__github__list_issues"]`) restricts auto-approval only: an unlisted tool still runs.
- The Study → MCP servers → **Add a server** adds, turns off or removes servers (paste a README's JSON, or a name and a command or URL); changes apply after `tomo restart` (the page has a Restart button).
- An entry that cannot work as written (a name with characters other than letters, digits, `.`, `_`, `-`; no `command` or `url`; an unknown `type`; a field of the wrong kind such as `"enabled": "false"`) is a config error: `tomo doctor` and `tomo status` name it and the daemon refuses to start.
- `tomo doctor` shows per server the last connection state the running Tomo saw (`data/mcp-status.json`: names, states and times only) and, with an `oauth` block, whether a sign-in is stored, expired or renewable (never the token).

**Who sent the turn (`passSender`).** With `"passSender": true` on a stdio or http server, Tomo connects to it itself (instead of the Claude CLI) and adds the turn's sender to each `tools/call` request, in `params._meta`:

```json
{ "tomo/sender": { "channel": "telegram", "id": "123456789", "person": "Sam" } }
```

`id` is the channel's sender id; `person` the matching people record's name, if any. Present only when exactly one person sent the turn in flight and the call is the conversation's own, not a subagent's (a background agent may have started on another turn). Left out with several senders, yours and a group's together, a summoned group, or while a scheduled job, heartbeat or background task runs on the conversation (also when a message was steered into it), so a server can refuse a call without it. A `tomo/sender` from the model's side is dropped. Refused with `oauth`, `tools` or an `sse` server. Off by default.

**OAuth.** An `oauth` block gives a remote HTTP/SSE server harness-managed OAuth:

- The authorization server is discovered from the RFC 9728 `WWW-Authenticate` challenge unless `authorizationServer` is set; authorization-code + PKCE; a dynamic client registered when needed; tokens in `~/.tomo/workspace/secrets/mcp-oauth.json` (`0600`), refreshed silently near expiry, injected as `Authorization: Bearer <token>`. The agent never sees them.
- A sign-in follows the [MCP authorization rules](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) and stops, naming the check, when: the provider's metadata has an `issuer` other than the address it was asked for, letter for letter; the metadata does not list PKCE `S256`; or the browser comes back with another `iss`, or without one though the metadata promises it. Tomo registers as a `native` client. The provider is looked up again at each sign-in, so when a server changes provider Tomo registers with the new one; a configured `clientId` that was used with the old one is not sent to it (set the new id, or `authorizationServer` if the id is right). Servers with the same `tokenStoreKey` share one sign-in, so they have to use the same provider. A stored sign-in keeps refreshing with the provider that gave it; none of these checks end it.
- Browser login: a **Sign in** button on the server's card in the Study → MCP servers (opens a new tab; the card updates when done). Tomo also forwards the authorize URL to your private Telegram / iMessage chat, if any, without blocking the session. When the browser's localhost redirect cannot reach the Tomo host, paste the full redirect URL into your private DM: Tomo matches its single-use `state`, exchanges the code with the server-side PKCE verifier and stores the token.
- Once signed in, the server is hot-mounted into live sessions; older SDKs and rejected runtime updates mount it in the next session.
- `/mcp` shows configured servers, per-session mount state, token expiry, pending authorization and the latest auth failure; `/mcp login <server>` starts or reuses one background flow.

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

Tomo can load [Claude Code plugins](https://code.claude.com/docs/en/agent-sdk/plugins) — bundles of skills, agents, slash commands, hooks, and MCP servers — into its sessions. Add a top-level `plugins` array:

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
> A plugin that carries hooks (a `hooks/` folder, as every mod has, or `hooks` in its `plugin.json` or in a skill's or command's front matter) is not loaded in a session a group steers, with everything else in it; the log names it. A folder of plugins is left out whole when one of them does. See [Permissions and privacy](permissions-and-privacy.md#private-memory-and-group-turns).

## Memory writes

Tomo writes its memory (`~/.tomo/workspace/memory/`) with its memory tools: `memory_write`, `memory_str_replace`, `memory_append`, `memory_move`, `memory_delete`, and for reading `memory_list`, `memory_read`, `memory_search`. They check a file's version before replacing or deleting it, and keep the old content for 30 days in `~/.tomo/data/memory-history/` before any write that loses some.

- **`content_file`**: `memory_write` can take its content from a file (an absolute path) instead of a long argument. Only the workspace's `tmp/` and the folders in `memory.contentFileRoots` (absolute or `~/` paths, e.g. your worktrees; default none) can be read; links are resolved before the check. Plain UTF-8 text, at most 256 KB, one name (no hard link). Refused even inside those folders: memory itself, the workspace's `secrets/`, Tomo's data, logs and config, `~/.ssh`, `~/.gnupg`, `~/.aws`, the keychains, and anything named like a key or credentials (`.env`, `*.pem`, `id_rsa`, `credentials.*`, …). Not on a turn a group is part of. The write is then checked like any other (version, description, size, old version kept).
- **Sub-sessions** started from your conversation may only `memory_write` and `memory_append` under `memory/projects/` (not `MEMORY.md`, `private/` or elsewhere; no in-place edits, moves or deletes). Their writes carry `<!-- written by sub-session s12, 2026-11-29 -->`, so `memory_search` for `sub-session s12` finds them. A sub-session started from a group only reads memory.

### The write record

- Every memory-tool write is recorded in `memory_writes` (`~/.tomo/data/tomo.db`): when, tool, file, versions before and after, the lines removed and added (up to 16 KB each), where the old version was kept, and who wrote it: `turn` (a turn of your conversation: a message's, or any other turn that may carry your words), `auto` (a scheduled job's or a heartbeat's turn with no message beside it, no background work running and no interrupted message handed to it), `pass:<day>` / `upkeep:<week>` (the daily memory pass and weekly upkeep that run with the rollups), `group:<key>`, `task:<id>`, or `outside` (see below).
- The removed and added text is dropped after 30 days, like the old versions; the rest stays. It holds private memory, so like the rest of `data/` it is closed to group turns and not shown in the web UI.
- A write the record could not take still lands (the files are the memory) and is counted in `~/.tomo/data/memory-ledger-missed.jsonl`.
- `memory_runs` records each daily pass and weekly upkeep: done (its turn completed and its rollup landed; not proof of thoroughness: the write count beside it is the evidence), ran but the rollup did not land, skipped and why (context too full, a group summoned in, a forced compaction took part or all of the day, the day's rollup written before its pass ran; a later attempt for that day replaces it), or failed. When your private chat fills up during the day and yesterday is not rolled up yet, that rollup and its pass run right then instead of waiting for the hourly check. If the model rolls a past day up by itself first, the day is recorded as skipped and your next turn is asked to make the pass up from the conversation history.
- `tomo memory status` shows the last 14 days of both, how many writes the record is missing, both cores' sizes against their budget, and how many topic files have no description.

### `memory.storeGuard`

What happens when something writes a Markdown file under `memory/` directly (Write, Edit, MultiEdit, NotebookEdit, or a shell write such as `>>`, `tee`, `cp`, `mv`, `rm`, `sed -i`), a subagent included:

- `"enforce"` (default): refused, pointing to the memory tools.
- `"warn"`: allowed and logged (`Direct write to memory`, with session, tool, path and subagent type), to find what still writes directly before switching to `enforce`.
- `"off"`: not checked.

Attachments under `memory/incoming-*/`, reads and non-Markdown files are never affected. Sub-sessions keep a stricter guard (no direct writes under `memory/`). On a group's turn (a group session, or a summoned group's turn on your DM) a direct write is refused whatever this says, and a group's sandboxed shell cannot write under `memory/` at all (the shared files go into your own prompt). The shell check reads the command text: it catches habits, not a determined script.

### The nightly memory check

Once a day from 03:00 (or the first hourly check after, if Tomo was not running), when there are unchecked recorded writes, a separate model call (`memory.verify.model`, default `"sonnet"`) checks them.

- **Its reach**: it starts fresh (none of your conversation, nothing saved, sends nothing); its only tools read: `memory_read`, `memory_search`, `memory_list` with your private reach, `recall_conversation` over your conversation (and, as there, your group chats), and one that hands in verdicts.
- **Four lenses**: **evidence** (the conversation supports it; a `said` line, a rule or a commitment must be your words or a clear yes; what Tomo read with a tool, a `from:<source>` line or an unmarked line that reads like a device state, a count or a status, must not contradict what Tomo itself reported then, and in your own turns must have been reported; such a reading saved in an `auto` turn that no message mentions passes unchecked, since tool results are out of the check's reach; a preference, a fact about you or an `inferred` line a scheduled turn added still needs the conversation behind it), **temporal** (a plan kept apart from what happened; a passed date proves nothing happened), **preservation** (nothing still true lost in a rewrite or deletion), **placement** (nothing from the private list in a shared file; no password, code, card or account number, ID number). Group and sub-session writes get preservation and placement only (their conversation is out of reach).
- **Volume**: about 150 KB of changes a night, in sessions of at most about 50 KB and 30 changes; the rest waits; a change waiting over 7 days is no longer checked.
- **Outcomes**: a change with a verdict on every lens is marked checked, however its session ended; each failed or unsettled ("hold") lens goes to `memory_checks` in `tomo.db`. A session that times out, runs out of turns or ends early keeps its verdicts, the night goes on, the run is recorded failed (incomplete). A change two sessions left incomplete is given up (status counts it apart from those that waited too long).
- **Failures**: Claude unusable (not signed in): the night is skipped. A rate or usage limit, overload, network failure, or two sessions in a row ending in error: the night fails. Either way changes in flight are not counted as tried. A shutdown waits a few seconds for the verdicts so far and records the run interrupted; an interrupted run (or one whose process died, found by its stopped heartbeat) does not use up the day: it runs again at the next hourly check, once that day.
- **Cost**: in the usage ledger as background work, except a stopped or timed-out session, which returns no usage (the log notes it).

**Edits outside the memory tools.** Once a night, before the check builds its input, Tomo compares every memory file's version (cores, `private/`, `groups/`, `journal/` included; not the people registry or attachments) with what the last scan saw, carried forward through the recorded writes since.

- A file whose version is not accounted for gets one `outside` record: created, changed or deleted, versions before and after. A tool write whose version-before is not the known version also reveals an edit in between, even if the write has since hidden it.
- No text is recorded (the pre-edit content is kept nowhere); these records are not checked; `tomo memory status` counts them. A record carries the time the scan found the edit, not when it was made.
- The first scan only takes a baseline, silently.
- An incomplete scan (out of time, a folder or entry unreadable) records nothing that night; status shows the last complete scan, flags it past two days, and says when attempts since were incomplete.
- A file that cannot be read safely (a link, a hard link, changed while read), anything under a linked folder, and a file over 1 MB keep their last known version: never reported deleted. A file over 1 MB is not read, so its edits go unreported while that large, and it is not offered for the re-check (`tomo memory verify --dry-run` counts them). A file present but never readable (or over 1 MB when first seen) is remembered as present and its first readable version taken without a record. Known limit: such a file deleted by hand and recreated by a memory tool before the next scan is not reported.
- Paths outside the scan (attachments, the people registry, hidden names) are not compared, recorded writes included.
- A space's notes (`private/spaces/`) are not scanned, except a project's: an edit to those made around its memory tools is recorded and also listed as a finding for your own conversation to look at, because a project's prompt carries its notes.
- In the daemon the scan yields the event loop as it goes (at most 10 s of its own work, 2 minutes on the clock). When two scans overlap (nightly and `tomo memory verify`), only the one started from the latest saved state records. A write the record missed (`memory-ledger-missed.jsonl`) shows up as an outside edit.

**Re-checking old content.** A line never touched again ("the interview is next Wednesday") can go stale, so after the changes, in the same run, about 10 memory files are read (their first 16 KB) and judged on the temporal lens alone: something upcoming or current whose date has passed, a relative date with no absolute one, or a current state the conversation shows has changed (fail); an undated present-tense status of something that changes, unconfirmed by the conversation (hold).

- Order: never re-checked first, then longest since last offered. Skipped: a file re-checked at its current version within 60 days, `journal/`, `archive/`, empty files, files that night's changes touch.
- Its own session, same read-only tools and limits, inside the night: only when the changes left nothing for a later night and all their sessions completed, in what their bytes left of the 150 KB (at most about 50 KB, one session); a night with no changes but files due runs it alone. A file too big for what is left keeps its place for a night with room.
- A file offered but given no verdict, or gone or blank when read, goes to the back; a re-check stopped by a shutdown or unavailable Claude keeps every file's place.
- Findings go into `memory_checks` (marked re-check, no change behind them), kept 30 days from the read, and close the same way: `fixed` once your own conversation rewrote or removed the quoted lines.

**Shadow mode** (default, `memory.verify.act` false): the check only records; nothing reaches you or Tomo.

- `tomo memory status`: shadow or acting; per day writes passed, failed or held; open findings and the oldest's age; parked, waiting for you, closed; backlog; never-checked changes; outside edits; files re-checked in 60 days; how the 14 days' findings ended by lens and verdict: fixed, dismissed, still open (counts only; a lens with many dismissed raises false alarms).
- `tomo memory checks`: findings still to handle (open, parked, waiting) in full, with on how many days `memory_check_list` returned each; `--all` adds closed ones and their notes.
- `tomo memory verify --dry-run`: what tonight would take, outside edits the scan would record, files due for re-check (sizes and counts, no model call). `tomo memory verify` runs one check now.
- These quote private memory, so `tomo memory status`, `checks` and `verify` refuse in a group's shell and a sub-session's shell.
- A finding's text (and its closing note) is dropped when the oldest write it quotes passes the 30 days, with that write's text.
- `"memory": { "verify": { "enabled": false } }` turns the check off.

**Acting** (`"memory": { "verify": { "act": true } }`): the findings go to your DM session, only to your own turns there.

- **`memory_check_list`** returns up to 10 open findings (fewer when long: the answer stays under about 20,000 characters and says how many more wait), urgent first, then oldest: file, lens, fail or hold, quoted lines, reason, evidence (for preservation, where the old version is kept), and how to handle each lens: a misquote corrected to your words; an overstatement cut back; a sourceless line looked into (your "ok" to a proposal, another source) before being marked `inferred` and dated, never deleted; a plan written as an outcome returned to what is known; lost content restored from the kept version; private content in a shared file moved under `private/`; a password, code or number removed (at most noting where it is kept). Everything quoted is fenced and labelled as data.
- **The daily memory pass** says only how many are open, in one fixed sentence ("the nightly memory check has N open findings: call memory_check_list and settle each before the rollup"); that nudge is dropped while a group is summoned into your DM.
- **`memory_check_resolve`** closes each. `fixed` is accepted only when the record shows, after the finding, a change from your own conversation (your turns, the daily pass, the weekly upkeep; not a group or sub-session) to that file doing what the lens asks: for evidence, temporal and placement, removed lines matching the quoted ones; for preservation, added lines matching the lost ones; for placement and preservation a move or delete of the file also counts. Frontmatter, headings and lines under 12 characters are not matched. Refused when the finding's lines are past the 30 days. Tomo's word or touching the file is not enough; the fix is checked next night like any write. Otherwise `dismissed` (needs a note saying what was done) or `ask_owner` (waits for you; Tomo adds a todo to ask).
- **Both tools exist only on your DM session with `act` on**, and check each call: only your own turn on the full prompt. A summoned group's turn, a mixed one, or yours while a group is summoned in (or still on the shared prompt after one) gets one fixed refusal before anything is read.
- **Urgent findings** (a placement fail): the hourly memory-check tick queues one note to your DM session ("The memory check found N findings that should not wait: call memory_check_list now and settle them."), taken only by your own turn on the full prompt. A finding is marked noted only in the database write that queues its note, or while a saved note is still waiting; a taken note does not cover later findings, an unsaved note covers nothing (the next tick retries). Turning `act` off drops a waiting note and its findings count as not noted. A hand-run `tomo memory verify` leaves the note to the daemon.
- **Parking**: a finding returned on three different days and still open stops being returned (status and the weekly upkeep count it; it can still be closed). Only an actual rendering by `memory_check_list` counts, once per local day, only for a day later than the last counted (a clock or zone change back cannot count twice); it counts when the tool returns, even if a later safeguard replaces the answer (when the credential redactor is unavailable).
- **The weekly upkeep** gets one line of counts: open, parked and waiting findings, listed topic files without description (`memory_list` marks them), and how many of the last 14 days' writes the check never reached or gave up on. With the check on and acting, it does not check the week's `said` lines itself (the evidence lens covers them); with `act` or the check off, it does.
- **No nudge, note or log line carries a finding's text**: nudges (all logged), the weekly line and the note (pending notes live in `tomo.db`) are counts and fixed text; the text is only in `memory_check_list`'s answer. The two tools' calls are withheld wherever tool calls are observed: the daemon log, `tomo watch` and the activity log show tool, finding id, outcome and a fixed result line; the web UI shows the outcome and hides the answer, in your own chat too. Exception: a resolve result whose call is outside the loaded part of the chat can show its "Finding #N …" line (id and outcome, no text).

## Continuity heartbeats

With `continuity` on, Tomo gets a periodic heartbeat (every `continuityIntervalMinutes`, default 55) — unstructured time to reflect, tidy memory, or prepare something for the next conversation. Standing instructions for heartbeats live in `~/.tomo/workspace/CONTINUITY.md`; `tomo continuity` triggers one by hand.

`continuityScript` can be an object (above) or a simple path string, e.g. `"continuityScript": "~/bin/tomo-continuity.sh"`. Relative paths resolve under `~/.tomo`; the script runs once per heartbeat (scheduled or manual), and its stdout/stderr or failure status is appended to the heartbeat prompt. `tomo todo due` is a good thing to call from it.

## Voice messages

A voice message you send (an iMessage audio message, a Telegram voice message or audio file, an audio file attached in the web or iOS app) is transcribed on your Mac with Apple's on-device speech recognition (SpeechAnalyzer); the text goes to Tomo beside the audio file's path, marked as a transcript so it is never taken for typed words. Nothing leaves the Mac.

- `voice.language` (default `en-US`): a BCP-47 locale such as `zh-CN`, `zh-TW`, `yue-CN` or `en-GB`, one of `SpeechTranscriber.supportedLocales` (about forty on macOS 26). Its model downloads on first use (a few seconds). The Study → Config picker ("Voice messages") lists exactly those locales; a pick is saved to `config.json` and applies from the next voice message without restart. A hand edit applies after `tomo restart`.
- Needs macOS 26 or later and the Xcode command line tools (`xcode-select --install`): Tomo builds its speech helper (`native/tomo-speech.swift` in the package) with `swiftc` on first use and keeps it in `~/.tomo/cache/speech/`. Without the tools it does not try (so macOS never shows its "install the developer tools" dialog because of Tomo) and voice messages arrive untranscribed.
- Core Audio reads iMessage's CAF, Telegram's Ogg/Opus, M4A, MP3 and WAV; a file it cannot open is tried once through `ffmpeg`, if installed.
- No transcript (another platform, no `swiftc`, an unsupported language, a message's transcripts over 45 seconds): the message still arrives with the path; the reason is logged.

**Voice in, voice out.** When the message Tomo answers was a voice message, the reply is spoken, made on your Mac with `say` in a system voice for `voice.language` (Tingting for `zh-CN`, Samantha for `en-US`, …; a reply plainly in the other script gets a voice for that).

- Only prose is read: `MEDIA:` lines, code blocks, tables and links are left out (a link's label is read). A long reply is cut at a sentence end to about 90 seconds (30 seconds in a group). A silent turn, error, stopped turn or undelivered reply speaks nothing.
- Tomo is asked to keep a spoken reply short and conversational, and to send anything that cannot be read aloud (a link, code, a table, a long list) as a separate text message, never spoken, mentioned in the voice reply.
- In a private iMessage or Telegram chat the reply comes as voice instead of text, piece by piece: each part the voice can say whole goes as a voice message; a part it cannot (a link or web address, code block, table, picture or file, over about 90 seconds), or whose voice was not made within 20 seconds or not sent, goes as text. The text stays in the history on the web and in the app.
- `voice.replyTextToo: true` sends the whole reply as text first, then the voice (default `false`).
- `voice.reply`: spoken replies in private chats (default `true`). `voice.replyInGroups`: in groups (default `false`, since a spoken copy reads as saying everything twice), and then only when the answered message is a voice message. A voice message from a group summoned into your private chat gets no voice (Tomo answers it in the group).
- `say` is macOS only: elsewhere the text goes out as usual. Changes apply from the next reply after `tomo restart`.
- iMessage: a native audio bubble through imsg's `send.attachment` with `audio: true` (imsg 0.22 or later and the IMCore bridge, `imsg launch`); without the bridge an ordinary audio attachment.
- Telegram: `sendVoice`, Ogg/Opus with `ffmpeg`, else M4A (also played as a voice message).
- Web and the iOS app: an audio file in the reply, under the text.

## Steering

By default a message you send while Tomo is mid-task is steered into the running turn at the next tool-call boundary, so "stop", "wait" or extra context reaches the model at once. With no tool calls left, it runs as its own follow-up turn right after. iMessage fragment settling still applies first; system turns (cron, continuity) stay queued. `"steering": false` or `TOMO_STEERING=false` keeps mid-turn messages queued behind the active turn.

**What the turn is waiting on gives way.** When your message has waited about 2.5 seconds and the turn is still held by a shell command or a subagent, that call is moved to the background, as **Move to background** in the web UI does. The command or subagent keeps running and reports when it ends, a failure as a failure. Tomo is told what was moved and that it is not finished. The CLI can move a shell command only from about 3 seconds after it started, so expect Tomo to read a message 3 to 4 seconds after you send it. This holds in your main conversation, spaces and projects, and for what you (or the conversation that owns it) write to a task on this machine.

- Still waited for: an MCP tool, a web search or fetch, a command a subagent is running for itself, and the model while it thinks or writes.
- Never for a group's message (yours there included), a scheduled job, a heartbeat or a task's report. Not with steering off, on OpenCode, while a compaction is about to reload the session, or with `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` set.
- Stop ends the turn, not what was already moved: that goes on and reports. Stop it by itself in the web UI, or ask Tomo to.
- A command that was moved is no longer bound by its own `timeout`. The CLI stops it, and Tomo is told, if it is still running after 30 minutes in the background.
- An ordinary compaction waits for background work, so also for what was moved; the forced one (`lcm.forceCompactAtPct`) does not wait, and stops it.

## Proactive messages

`proactiveDelivery` decides where a message Tomo sends you **on its own** goes: a scheduled job's reply, a background turn that ran after a turn ended, a `send_message` to you from a heartbeat or a sub-session report, and Tomo's notices (a full disk, a failure kept out of a chat, a channel fault). Prompts needing your answer in the chat (permission, credential, MCP login) stay in the chat.

| Value | What happens |
|---|---|
| `"chat"` (default) | The full message goes to the private chat you last wrote from (Telegram or iMessage). |
| `"app"` | The message goes to your conversation in the web UI and iOS app; your chat gets one fixed line ("Something new for you. Open the app to read it.", never the message) so your phone rings. Messages close together ring once: the first after about two seconds, then at most once a minute. The line is sent whether or not you already read it. |
| `"app-only"` | As `"app"`, without the line: nothing rings, unless a phone gets [notifications](#notifications-in-tomo-for-ios). |

- **Replies are not affected.** A turn answering your message (any channel, web included) replies where it came from, and its `send_message` to you goes to your chat. A message you send while a routed turn runs waits and gets its own reply turn in your chat. `edit_message` and `unsend_message` without a match never pick the line. Groups and anything a group started (its scheduled job, a summoned group's turn) are not affected. A `send_message` naming a channel (`imessage:<handle>`) goes there. After you give a credential Tomo asked for in your chat, the answer comes back there.
- **Pictures and files** still go to your chat; they show in the app too.
- **Fallback.** With the web UI not running (`web` off or its server down), everything goes to your chat in full, as with `"chat"`; so does a message that cannot be written to your conversation (a full disk), without the line. Whether the iOS app is paired cannot be seen from the Mac: with the web UI running, the conversation holds the message until the app or a browser opens it.
- In the app and web UI they show with the channel "App"; a `send_message` and a notice carry the "sent on its own" label.

### Notifications in Tomo for iOS

Off until a push relay is set. Apple takes notifications only from the app's own developer account, so Tomo hands them to a relay that holds that account's key; whoever runs one gives you a relay line, `https://<relay>#<key>`. In `tomo config`, under Push, paste it: Tomo asks the relay whether it takes the key, writes the address to `push.relay` in `config.json` and the key to the macOS Keychain. Restart Tomo, then switch notifications on in the app; it registers the phone with this Tomo.

With at least one phone registered:

| Your last message to Tomo was sent from | The reply | A message Tomo sends on its own |
|---|---|---|
| Telegram or iMessage | In that chat, no push | As `proactiveDelivery` says, but the ring (`"app"` or `"app-only"`) is a push |
| Tomo for iOS | In the app, and a push | In your conversation, and a push |
| The web UI | In the web UI, no push | In your conversation, and a push; no push while the web UI is in use |

- **A reply rings with its words**; one that is only a picture or a file rings with the phone's fixed line. A reply Tomo ends by choosing to say nothing more (`NO_REPLY`) rings too, with what it wrote before, when any of that reached the app. A turn that says nothing at all rings nothing, and neither does one you stopped. A reply that does not end on `NO_REPLY` rings even when none of it could be put in the conversation. A line in a reply shaped like an incoming message's marker reaches the phone with the same warning ahead of it as in the app.
- **One or the other.** A phone whose push fails for now (the relay or Apple is down, or takes over 5 s) is tried once more. When no phone took the push, it falls back to the chat: the full text with `"chat"`, the fixed line with `"app"`, nothing with `"app-only"`. A reply's fallback is the line, since the reply is already in the app. A relay that took the push but answered too late cannot be told from one that did not: then both ring, rather than neither.
- **Several phones.** When one took the push and another still did not, the chat gets that message too: the phone that missed it may be the one with you. While the same phone goes on missing them, the others are enough and the chat stays quiet, so you are not told of every message twice; once it has taken a push, its next miss counts as new.
- **In use** means a browser tab that is visible, has the focus, and saw the pointer, a key or a scroll in the last two minutes. The app never counts.
- A message Tomo sends you with `send_message` while it answers you in the app or the web UI stays in that conversation, and is pushed like one it sends on its own. One it addresses to a chat by name goes to that chat.
- **Spaces.** A reply in a space to a message you sent from Tomo for iOS is pushed, and a tap opens that space; one to a message from the web UI is not. A space has no chat behind it: a push for a space that no phone took is not made up for in any chat (the reply is in the space), and does not count as that phone's miss for the rule above.
- Messages to and from groups are never pushed. Pictures and files go to the chat as before.
- **What leaves your Mac.** The text is shortened, encrypted for the phone with a key only the phone and this Tomo hold, and decrypted on the phone. The relay and Apple see the phone's push token, the time, the size, and whether it is a message or a task waiting for you.
- **How many went out.** Each push is one `"Push"` line in `~/.tomo/logs/tomo.log`, without the text: `kind`, `reply`, `sent` (to any phone), `phones` (each one's outcome and tries), and `chat` (what the chat got: `nothing`, `text` or `line`). `grep -c '"msg":"Push"' ~/.tomo/logs/tomo.log` counts them.
- With no relay, no key in the Keychain or no phone registered, everything works as if this section did not exist.

## Durable inbox

Every message Tomo accepts is written to the `inbox` table of `~/.tomo/data/tomo.db` (committed) before the channel is told it was received, and stays there until a turn has consumed it. An old `data/inbox.jsonl` is imported once and renamed `inbox.jsonl.migrated-<ts>`; `tomo db export inbox` writes it back for a rollback. If the daemon crashes, is killed or restarts while messages are waiting behind a turn, the next start answers them, with a note to the model that they are late. Messages that pile up still coalesce into one turn, as they would have live.

- A redelivered message (same channel, chat and message id) is answered once.
- A turn that was already running when the daemon died is not re-run, because it may have called tools or sent part of a reply already. The session is told to check instead.
- A message older than `inboxReplayMaxAgeMinutes` (default `360`) is recorded in the transcript as not processed rather than answered late.
- Web UI requests, the group secret and attachment bytes are never written there; attachments are reloaded from their saved copies (`saveInboundImages` / `saveInboundFiles`), and one that was never saved is dropped with a note.

Set `"inbox": false` or `TOMO_INBOX=false` to turn it off. Waiting messages are then held in memory, and a graceful shutdown records them as not processed.

## Interrupted subagents

Each session's running subagents and background commands are mirrored to `~/.tomo/data/running-agents.json` (atomic write at every start and end), covering a crash as well as a restart. On the next start each session that had some running gets one `interrupted-agents` event with their ids, descriptions, types and last activity.

- With `interruptedAgents.autoResume` on (default), the event tells the model to resume each resumable subagent at once with `SendMessage` to its id (unless the owner said not to), having it first check how far it got and which side effects happened. With it off, the model is told and decides.
- Explore/Plan subagents and background commands cannot be resumed.
- A hook on `SendMessage` enforces the limit, whichever turn sends it: each resume of an interrupted subagent is counted in the same file before it is allowed (a count that cannot be written refuses the resume); after 3 it refuses. A subagent cut off again after 3 resumes is reported to the owner as failed. The count clears when the subagent ends on its own.

```json
{ "interruptedAgents": { "enabled": true, "autoResume": false } }
```

`"interruptedAgents": false` (or `{ "enabled": false }`) or `TOMO_INTERRUPTED_AGENTS=false` turns it off and removes the file, so turning it back on starts clean.

## Sub-sessions

On by default (`"subsessions": { "enabled": false }` turns them off). The owner's conversation gets `task_spawn`, `task_progress`, `task_transcript`, `task_cancel`, `task_message`, `task_done`, `task_needs_owner` and `task_compact`: Tomo can hand a long task (a PR to see through review, a long investigation) to a separate background session that survives restarts and reports back. Each runs under `task:<id>` (`s1`, `s2`, …).

Workers call `task_progress` with the complete `steps` array and any new `decisions`. Each step has a stable `id`, a `label`, a status of `pending`, `active`, `done` or `skipped`, and an optional `note`. Only one step can be active. The response counts completed steps over all steps and returns cumulative decisions (`what` and `why`). Coordinators query the same tool by `thread_id` in a project or `id` in a DM or group. `task_checkpoint` separately saves side effects and recovery information.

- What a task has to say to you (answers, news, questions) and its report go to the main conversation first, which decides whether, when and how to tell you (`ownerMessages`) and what to remember.
- Sub-sessions write memory only under `memory/projects/`, through the memory tools ([Memory writes](#memory-writes)); everything else goes in their report.
- With them on, the owner conversation's system prompt gets a short section on when to answer in the turn, use a subagent, or start a sub-session.

```json
{ "subsessions": { "enabled": true, "maxRunning": 2, "maxRunningPerProject": 2, "maxOpen": 5, "maxOpenPerProject": 5, "maxContextTokens": null, "defaultModel": null,
  "mirror": "turn", "maxActiveHours": 24, "quotaPauseAtPct": 85,
  "idleCompact": { "enabled": true, "idleMinutes": 55, "minTokens": 150000 } } }
```

- `maxRunning`: tasks working on their own at once; more wait queued. Your message to a task is never queued; a note from the main session to a task waiting on something external waits for a slot like any autonomous start.
- `maxRunningPerProject`: how many of those one project's tasks may be, so a project cannot take every slot. Its further tasks wait queued (nothing is refused) while other conversations' tasks start past them. Your own message to a task does not wait for this either.
- `maxOpen`: tasks not finished, cancelled or failed; `task_spawn` refuses beyond it.
- `maxOpenPerProject`: how many of those one project may hold. All projects together never take the last two of `maxOpen`: those stay your main conversation's.
- These four limits can be changed in the web UI (Study, Config, **Settings**) and apply at once, without a restart. A lower limit stops or cancels nothing: tasks already working or open stay, and the limit holds for what starts next. The page takes whole numbers from 1 to 99 and refuses a per-project limit above the limit for all tasks (and the reverse); in the file, a larger number is allowed and a per-project limit above the total is simply never reached. A limit you edit in the file while Tomo runs waits for a restart, and the page marks it so.
- `maxTurns`: **deprecated, ignored** (a warning in the log). Turns are not capped: a turn runs until the model ends it or it goes silent past `liveSessionTimeoutMs`. Between turns, `maxActiveHours`, `quotaPauseAtPct` and the pauses for no progress or failing turns stop a task that keeps going.
- `maxContextTokens`: a task's auto-compact window (at least 100000). Only the Agent SDK's auto-compaction compacts a task for size; this is passed as `CLAUDE_CODE_AUTO_COMPACT_WINDOW` for task sessions only (capped at the model's window; it compacts a little below). Unset: the SDK default (on current 1M models, near 400K). After an automatic compaction the next turn starts with the task record, as after `task_compact`.
- `idleCompact`: a task's prompt cache lasts an hour, and a large task woken after that pays to re-read its conversation. When a local (not cloud) task has been idle `idleMinutes` (default 55; above 0, under 60) with nothing running or owed, and its last turn's context reading (never an estimate) was at least `minTokens` (default 150000), the conversation that started it (main or group) gets one note: status, size, idle time, the cache's remaining minutes, last checkpoint or step.
  - That conversation may compact it with `task_compact` (only a `/compact`: no wake, no message; refused for a running, ended or cloud task; the record keeps when and the context before and after, shown by `task_progress`). You hear of it only if Tomo tells you.
  - One note per idle stretch: a new turn restarts the count; a task compacted since its last turn gets none; a stretch already past the hour gets none (after a restart nothing is sent for old tasks); an unread note whose cache expired, or whose task has run since, is taken back. `"enabled": false` turns it off.
- `defaultModel`: for a task naming none (unset follows `model`). Haiku is refused.
- `mirror`: how the main conversation follows you and a task.
  - `"turn"` (default): after you write to a task directly, the main conversation takes a short silent turn to read the exchange (it can act, e.g. tell another task); what the task says on its own waits for its next turn; no silent turn during the quota pause.
  - `"note"`: it reads the exchange only on its next turn.
  - Either way each exchange is shown once and it sends nothing by itself. A silent turn reuses the prompt cache but costs a little; use `"note"` if it adds up.
- `ownerMessages`: where `task_reply` and `task_ask` go. Only `"via-main"` (default): to the conversation that started the task (a group's task never reaches your DM), as a note plus a short silent turn that passes it on, holds it, or folds it into other news.
  - A question (`task_ask`) goes to the main conversation, which answers it with `task_message`, ending the wait. When the call is yours it asks you first; a question with options reaches your chat as a numbered list under the task's title, and one digit sent back picks that option, for the last question shown there only (the web UI and the app show every chat's, so a digit works there too; in the web UI the options are also buttons). Anything else you write is an ordinary message, and Tomo reads it as your answer in words; a question in another chat stays open. You can also answer the task yourself (`/s s3 <answer>`, the web or iOS Tasks panel; replying to the old message in your chat does not reach the task). A task waiting on its question does not show as **Needs you**.
  - Writing to a task in the web Tasks panel keeps its answer in the panel (the main conversation still sees the exchange, per `mirror`).
  - The harness's notices about a task (paused: no progress, failing turns, stopped, `maxActiveHours`, the quota; gave up; a dropped check-back) and about the task list (unreadable, restored from backup, waiting for `/s trust`) go the same way, with why it stopped and, for failing turns, the category (a refusal such as `reasoning_extraction`, an API error such as `invalid_request`).
  - Only when the session registry cannot be read does a notice go straight to your DM; a note that cannot be saved falls back to your chat. A note is kept on disk until a turn reads it, across restarts.
  - `"direct"` (retired) runs as `"via-main"` with one warning at start.
- `quotaPauseAtPct` (0–100, default 85): a task's own turns (and the mirror's silent turns) pause, and you are told once which window and how full, while this share of the fuller usage window is used: the 5-hour or this week's (all models). No 5-hour window: the week alone. With API-key auth it holds nothing.
  - Readings are the last recorded in `~/.tomo/data/usage/limits.ndjson`. Before a task's own turn, a reading over 30 minutes old triggers one read, waited for up to 15 s (at most one per 30 minutes); a read unanswered in 60 s fails. A window with no new reading keeps the last known one. A reading older than 6 hours does not count (maybe an earlier login): with none newer, or unreadable, tasks run, and the log says so once.
  - Your message to a task always goes through.
  - To go on: tell Tomo (it lifts the pause with `task_message`; the record says the main session lifted it) or write to the task (`/s s3 …`). It is then not paused for usage again until that window resets (or the task finishes; an hour when the reset time is unknown).
  - Left alone with a known reset time, it goes on by itself a minute after the reset (pausing again if still high); without one it waits for a word.
- `maxActiveHours`: after this many hours working on its own (active time since your last message) a task pauses and tells you; your next message, or Tomo lifting it at your word, gives another stretch. `0`: no cap.

**Who can end a wait.** A `task_ask` question, a harness pause at a limit (usage, `maxActiveHours`, no progress, failing turns) and a task you stopped: you, or the main conversation. A cloud task at its spend cap and one that restarted Tomo: only your own message to the task (`/s s3 …`, the Tasks panel).

**Writing to a running task.** A message (yours, or one the main conversation passes on) reaches a task on this machine while its turn runs, right after its next tool call, and counts as read there. Such a message can steer the task (stop, change course) but never approves anything that needs a yes: the task asks with `task_ask`, and the answer to a question always comes with a turn of its own. A cloud task, an agent CLI task (Codex, Antigravity) and a task on OpenCode read it with their next turn; `task_progress` says which.

**Needs you.** A task is its own card (the web Tasks rail, `/s`); nothing is added to your todo list. A task whose report needs you (review and merge a PR, a choice) shows as **Needs you** with its ask and is not archived until dealt with. Writing to it yourself (web UI, iOS app, `/s s3 …`) clears it; the task or the main conversation (`task_needs_owner`) puts it back if something is still yours. Or tell Tomo (`task_done`), or send `/s s3 done` (`/s s3` shows the report number; `/s s3 done 2` clears only that report's ask; bare `done` means report 1). A report needing nothing just finishes. `subsessions.todos` is ignored.

**Tools.** A task runs unattended: no external MCP servers (from `mcpServers`, a plugin or a settings file) and no claude.ai connectors (Gmail, Calendar, Drive…); only Tomo's tools plus the built-in ones.

**Giving way.** A task on this machine, an agent CLI's too, runs at a lower priority with every command it starts (`taskpolicy -c utility` on macOS, `nice -n 10` on Linux), so a build in a task does not slow down your own conversation. A task alone on the machine is as fast as before. Your conversations, groups and a project's own conversation keep the normal priority; so does a task on OpenCode, whose commands Tomo starts itself, and an iOS simulator a task starts, which the system runs (an Xcode build itself is lowered). `TOMO_LOAD_AWARE=0` turns it off.

**From your DM** (Telegram or iMessage):

- `/s` lists your tasks; `/s s3` shows one.
- `/s s3 <message>` writes to it (waking a task waiting for you).
- `/s s3 stop` cancels; `/s s3 start` starts a queued one now, past `maxRunning`; `/s s3 model <opus|sonnet|fable>` changes its model from the next turn; `/s s3 done` says you did what its report asked.
- Only an exact `stop`, `start`, `done` or `model <name>` is a command; `/s s3 stop the deploy` is a message.

**State** lives in `~/.tomo/data/tomo.db` (tables `subsessions`, `subsessions_state`; `tomo db dump subsessions`). An old `data/subsessions.json` is not imported (a warning, the file left alone). If the table cannot be read at start, sub-sessions stay off until repaired and nothing is unlinked or cancelled. The service's invariants and their tests: [subsessions-invariants.md](subsessions-invariants.md).

### Cloud tasks (Claude Managed Agents)

Off by default. A task can run in Anthropic's cloud: [Claude Managed Agents](https://platform.claude.com/docs/en/managed-agents/overview) (beta) hosts its loop and a fresh Linux sandbox with internet. Billed to the API account (for Max or Ultra, the plan's API credits are a natural monthly cap), not the subscription's windows.

```json
{ "managedAgents": { "enabled": false, "credentialName": "anthropic-managed-agents-key", "defaultModel": "claude-opus-5-6",
  "perTaskBudgetUsd": 5, "baseUrl": "https://api.anthropic.com" } }
```

Opus 5.6 (the default `model` and `defaultModel`) needs 30-day data retention: an API organization or workspace with zero data retention gets a 400 on it. Tomo does not switch models by itself; set `claude-opus-5-5` or `sonnet` instead.

- `enabled`: lets `task_spawn` take `backend: "managed"`. By convention only when you ask for a cloud task (the tool description says so; nothing checks your words).
- `credentialName`: the keychain item with the Anthropic API key (stored with `request_credential`, service `tomo-credential-broker`). **Never put this key in `ANTHROPIC_API_KEY`**: in Tomo's environment it takes over every local session, which would then bill the API too. Tomo reads it for the cloud client alone.
- `defaultModel`: for a cloud task naming none.
- `perTaskBudgetUsd`: each task's cap at list price (tokens, web searches, $0.08 per session-hour). At the cap it stops and tells you; only your own word lets it go on (`/s s3 …`, or yours passed on verbatim), each go-ahead adding this much again. A message you wrote before the stop is kept and goes with your go-ahead; the main conversation cannot raise it. `task_spawn` can set a lower cap (`budget_usd`), never higher.
- `baseUrl`: the API endpoint (`ANTHROPIC_BASE_URL` is not used for cloud tasks).

What it gets: the brief, your quoted words, the `task_*` tools (text only), and the sandbox's tools (shell, files, web search and fetch). None of your files, memory, accounts or keys; no check-backs.

- The brief leaves this machine and stays on Anthropic's servers until the task ends, so `task_spawn` refuses one holding a stored credential or anything shaped like a well-known secret; later messages (yours or the main conversation's) are refused the same way.
- The remote session (history and sandbox) is deleted when the task is cancelled, fails, or is archived (a week after finishing); until then you can still write to a finished task.
- Tomo is the client: it follows the event stream and runs the `task_*` calls itself; nothing listens for inbound connections. After a restart it picks the session up without sending anything twice.
- Cloud tasks count toward `maxRunning` and `maxOpen`; the quota pause does not apply.

#### Repositories for cloud tasks

A cloud task can work on a listed GitHub repository, read-only or publishing a branch and pull request:

```json
{ "managedAgents": { "repos": {
  "owner/docs-site": { "access": "read" },
  "owner/tomo-managed-test": { "access": "write" }
} } }
```

- Keys are `owner/name`, any case; unlisted repositories are refused.
- `access`: `"read"` (default) only clones. `"write"` also lets Tomo commit to the task's own branch and open a pull request.
- `readCredential` / `writeCredential`: keychain items for its tokens; defaults `github-<owner>-<name>-read` and `github-<owner>-<name>-write`, lower-cased (e.g. `github-owner-docs-site-read`).

**Two tokens**, each stored with `request_credential` under its name, created at GitHub → Settings → Developer settings → Fine-grained tokens with **Only select repositories** and this one repository, expiring in 30 to 90 days (store a new one under the same name):

| Token | Name | Permissions | Where it goes |
| --- | --- | --- | --- |
| read-only | `github-<owner>-<name>-read` | Contents: **Read-only**, nothing else | Anthropic's git proxy, which clones into the sandbox |
| read-and-write (`"write"` only) | `github-<owner>-<name>-write` | Contents: **Read and write**, Pull requests: **Read and write** | Stays on this machine, for `push_branch` and `open_pr` |

**A write task can change its own branch, nothing else.** The sandbox has only the read-only token (`git push` fails); the task publishes through two tools Tomo runs here with the read-and-write token:

- `push_branch(message, files)`: the whole new content of each changed file (or `delete: true`) as one commit on `tomo/<task id>-<slug of its title>`, starting from the sandbox's checked-out commit. No other branch is written; this one is left alone if someone else moved it or made it the default. Regular files only (the executable bit is kept unless the call says otherwise; symlinks and submodules refused). 200 files, 2 MB in total and 1 MB per file a call, else a clear error.
- `open_pr(title, body, base?)`: a pull request from that branch, only while it is at the task's commit (into the starting branch unless told). Never merges; a repeat returns the open one.
- The default and every other branch stay out of reach whatever the protection settings. (The default-branch check runs right before each write; GitHub cannot make it atomic, so a change in the same second could slip between.)

`task_spawn` takes `repo` (`owner/name`) and optionally `branch` (default: the repository's default). Before starting it checks, saying what to fix: the repository is listed; the read-only token is in the keychain, sees the repository and **cannot push** (found out without writing); the branch exists (its commit is where the task starts); for `"write"`, the read-and-write token is present and can push. At session creation it checks the entry and read-only token again.

Neither token reaches the sandbox, brief, prompt, a tool result, a log line or Tomo's environment. Only the read-only token leaves this machine, inside the session's [`github_repository`](https://platform.claude.com/docs/en/managed-agents/github) resource. On finishing, the report gains the task's branch, last commit and pull request links.

### Agent CLI tasks (other vendors' subscriptions, over ACP)

Off by default. A task can run in another vendor's unmodified agent CLI on this machine, on your subscription with that vendor. Tomo talks to it over the [Agent Client Protocol](https://agentclientprotocol.com/) (v1, stdio) and never touches its login. Two are set up: Codex (OpenAI's Codex CLI, through the `codex-acp` adapter) and Antigravity (Google's CLI, `agy acp`, read-only).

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

- `enabled`: lets `task_spawn` take `backend: "acp"` with `agent` (a name under `agents`). By convention only when you ask for that agent (nothing checks your words), and only from your own conversation: never for a group, nor a task a group started.
- `roots`: directories a task's `cwd` may be in (it must exist, its real path inside one). With `roots` empty a `cwd` is refused, as is one inside `<workspace>/tmp/tasks/`. Without `cwd`, a task works in `<workspace>/tmp/tasks/<id>/`, deleted when the task is archived or forgotten, once its agent stopped (a `cwd` you gave is never deleted).
- `agents.<name>`: `command` (the adapter's executable; a bare name is looked up on `PATH`), `args`, `env`, `label` (shown in the web UI), `sessionOptions` (ACP session options pinned on every session).
  - The built-in `codex` entry is merged under yours: label `Codex`, `sessionOptions: { "mode": "workspace-write" }`, `INITIAL_AGENT_MODE=workspace-write`. An agent with no pinned options, or Codex pinned to a mode other than `read-only` or `workspace-write`, is left out with a config issue.
  - The built-in `antigravity` entry needs only `command`; its `args` and `sessionOptions.mode` cannot change, and of the CLI's own variables only the built-in `AGY_CLI_DISABLE_AUTO_UPDATE` is set (otherwise a config issue, entry left out).
  - Of Tomo's environment the CLI gets only `PATH`, `HOME`, locale, proxy and certificate settings, not tokens.

**Installing codex-acp**: a pinned [`@agentclientprotocol/codex-acp`](https://github.com/agentclientprotocol/codex-acp) in a directory of its own (not global, not in Tomo), `command` pointing at it:

```bash
mkdir -p /opt/tools/codex-acp && cd /opt/tools/codex-acp
npm init -y && npm install --save-exact @agentclientprotocol/codex-acp@2.14.0
```

Not `npx -y` (it would run whatever is newest at each start). The adapter runs its bundled Codex CLI; `CODEX_PATH` in `env` uses yours instead. Sign in once in a terminal (`codex login`); Tomo never logs in for it (a signed-out task fails and says so).

**Installing the Antigravity CLI**: one executable (not in the desktop app). Google's installer puts the newest in `~/.local/bin` and edits your shell profile; to pin a version in its own directory, download the archive its manifest names, check and unpack it:

```bash
curl -fsSL https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json  # version, url, sha512
mkdir -p /opt/tools/antigravity-cli/1.5.32 && cd /opt/tools/antigravity-cli/1.5.32
curl -fsSL -o agy.tar.gz <url> && shasum -a 512 agy.tar.gz   # must equal sha512
tar -xzf agy.tar.gz antigravity && mv antigravity agy && rm agy.tar.gz
```

Sign in yourself: `agy login` (a browser opens), check with `agy login --status`; a sign-in in the Antigravity app counts. The CLI keeps it in the system keychain; Tomo never reads it. Tomo turns off the CLI's self-update for the processes it starts; elsewhere run `agy` with `AGY_CLI_DISABLE_AUTO_UPDATE=true` to keep the version.

By default Google may use your conversations to improve its products, reviewers included ([terms](https://antigravity.google/terms)). Turn it off with **Enable Telemetry** in `/config` of an interactive `agy`, or Settings > Account in the app (kept with your account). Tomo passes `--disable-telemetry` too; do not count on it.

**Read-only tasks and code review.** `task_spawn` takes `read_only: true`: the task reads `cwd` and cannot write it (Codex pinned to `read-only`). Antigravity's tasks are always read-only. For a review, make a worktree of the branch inside a root, give its top as `cwd` (`git diff` needs its `.git`), and name the base in the brief ("review `git diff origin/main...HEAD`"). Fetch first: the task has no network.

**How it is fenced.** None of Tomo's hooks (memory guard, group privacy, the Bash sandbox) reach another vendor's CLI; what it can read and write is in [permissions-and-privacy.md](permissions-and-privacy.md#agent-cli-tasks).

- **The sandbox mode is pinned.** After every new or resumed session Tomo sets each `sessionOptions` entry and checks what the agent reports; if one did not take, nothing is sent and the turn fails. (Codex's own default mode lets its reviewer approve a step outside the sandbox unasked, and a resumed session falls back to it.)
- **Permission requests are refused** (approving one lets a step run outside the sandbox), except a call to the task's own `task_*` tools on the MCP server Tomo passed that session (its name has a random part, fresh at each CLI start, so no server of the CLI's own configuration can pass for it). Each refusal is noted on the task; Codex and Antigravity end their turn on one, and the next turn says what was refused.
- **Antigravity is held tighter**, since its settings and the repository can each get round its sandbox:
  - Its sandbox (`--sandbox`) is on: shell commands read only the system, common tool caches, the task's `cwd` and (for a worktree) the main repository's `.git`; they write only to temporary directories, caches and a few folders its sandbox leaves open; no network.
  - It does not see your Antigravity settings, rules, hooks, MCP servers or conversations: each task has `~/.tomo/data/acp/<id>/`, with settings Tomo writes before every start (an `allow` rule of yours would let a command run outside the sandbox unasked). Deleted with the task; not in backups.
  - Its session opens in an empty directory, not `cwd`: the CLI runs the hooks and MCP servers a repository defines in `.agents/`, outside the sandbox and unasked.
  - At every CLI start, before anything of the task is sent, it must run one command whose every file step its sandbox must refuse, and Tomo reads what the tool printed. Unconfirmed (no working sandbox, a changed CLI): nothing is sent, the turn fails. A short extra turn on your quota.
- Interrupting a turn (a message sent with interrupt), stopping a task, or Tomo shutting down ends the CLI's whole process group (Antigravity runs commands in their own groups and ends them when asked; only if it hangs or crashes can one be left, still sandboxed); the next turn restarts the CLI and resumes the session. A daemon shutdown leaves the task to resume at startup; an owner's stop does not.
- Each ACP setup request has a one-minute deadline; a prompt gets the local turn's inactivity limit (`liveSessionTimeoutMs`, default 10 minutes), renewed by text, advancing tool status or new tool output (not heartbeats or unchanged snapshots). A timeout or broken pipe ends the process group and counts as a failed turn, keeping the input for the normal retry or pause.

What it gets: the brief, your quoted words, the `task_*` tools (through `tomo task-bridge`, a small MCP server the CLI starts; calls run in Tomo), and the CLI's own tools. None of Tomo's memory; no check-backs.

- The brief and every later message go to that vendor, so they get the cloud task's secret check.
- Its model is the agent's: `task_spawn`'s `model` takes the vendor's id (e.g. `gpt-6-luna`, `gemini-4-carbon`; one the agent refuses is noted on the task, which runs on the agent's default); none, the default.
- Not under the Claude quota pause; Tomo cannot see that vendor's quota (the web UI shows "quota unknown"). Running out shows as failing turns, which pause the task as usual.

## Other agent runtimes (`runtimes`)

**Set up private chat.** Choose **Google Gemini** or **ChatGPT** in `tomo init`. Setup offers to install or update OpenCode (about 360 MB), reuses a matching install, and lists models from the installed catalog. You can skip Claude entirely for this conversation ([what that leaves out](#without-a-claude-login)). To change models, add a key or switch providers later (back to Claude too), stop Tomo, run `tomo init` again and start Tomo. You can keep your channels and workspace without `--force`.

- **Gemini** uses a [Google AI Studio API key](https://aistudio.google.com/apikey). If you have Google Cloud credits, use a project on the billing account that received them. Check billing before sending a message. Usage beyond the credits may incur charges. The first message tests provider access: if Google refuses it, the reply says whether it is the key, its permissions or its quota, and what to do.
- **ChatGPT** uses the same browser or device sign-in as `tomo login openai`: the browser one opens the link for you on a Mac.
- OpenCode stores credentials in its local database under `~/.tomo/data/opencode/state` when submitted, even if you cancel a later prompt. A new Gemini key becomes active and OpenCode keeps prior credentials. Revoke unused keys in Google AI Studio. These credentials are excluded from Tomo backups.
- Setup enables OpenCode, adds the model to `runtimes.opencode.models` and selects it for your owner session in `sessionModelOverrides`. It leaves the global Claude default and the group switch alone. If Claude itself reports no login, setup also sets `subsessions.defaultModel` to that model and says so, unless it is set already. A login it could not check (a usage limit, an overload, no network, an expired token) leaves tasks on Claude. When you pick another model later and tasks are on an OpenCode model, setup asks whether they should follow. Choosing Claude clears an OpenCode selection for the owner once the Claude login works (skip the login and your chat stays as it was), and asks whether tasks on an OpenCode model should go back too. Existing model overrides for other sessions still apply when you enable OpenCode.

### Without a Claude login

With only a Gemini key or a ChatGPT sign-in, your private chat (memory, reminders and scheduled jobs included) and the tasks you start from it work. The rest uses Claude until you change it:

| Does not work | Without Claude | With a Claude login (`tomo login`) |
|---|---|---|
| Group chats | Turn them on in `tomo config` → Group chats, set `runtimes.opencode.groups` to `true`, `tomo restart`, then send `/model <provider/model>` in the group. A group's tasks still need Claude | Work |
| Spaces (web UI) | Pick the model in the space's model menu | Work |
| Nightly memory check | No other way: the night is skipped | Works |
| Daily and weekly roll-ups, with their memory pass and upkeep | No other way. As a conversation fills up, Tomo is still asked to roll it up | Only while your private chat is on Claude: stop Tomo and choose Claude in `tomo init` |

Tasks set to an OpenCode model stay on it after you sign in to Claude; `subsessions.defaultModel` changes that.

### The `runtimes` block

Off by default. With it on, your own DM session, and the sub-sessions you start from it, can run on another provider's model through OpenCode, an optional runtime installed with `tomo runtime install opencode`; with `groups` on too, so can group chats. Every other session stays on Claude.

```json
{ "runtimes": { "opencode": { "enabled": false, "models": [], "groups": false } } }
```

- `enabled`: off (or the block absent), every session runs on Claude, and a `provider/model` id anywhere in the config is ignored with the startup warning under [Environment variables](#environment-variables).
- `models`: the `provider/model` ids (`openai/gpt-6.1-sol`, optionally `#variant`) that may be named, exactly as written. An entry that is not such an id refuses the whole list (a startup error) and no model is offered.
- `groups` (default off): with `enabled` on, a group chat can be put on a listed model, and a group you `/summon` into your DM session is answered there while that session is on one. See [Group chats on OpenCode](#group-chats-on-opencode-groups).
- A listed id is honoured as `sessionModelOverrides` for `dm:<owner>` (and, with `groups`, a group's key) and as `subsessions.defaultModel`. It is still ignored, with the warning, as the default `model`, as `lcm.forceCompactModel`, and as an override on any other session.

**Your DM session** runs on OpenCode while its model is a listed id: `/model <provider/model>` in your private DM (or the web UI's model picker); `/model <a Claude model>` goes back. Each side keeps its own conversation, resumed where you left it. Tomo's replies, memory tools and file guards are the same on both.

- Not on OpenCode: skills, plugins, external MCP servers and connectors, subagents and background tasks, steering (a message sent meanwhile waits for the next turn), `/rewind`, the web UI's live tool activity.
- Context is managed by Tomo (OpenCode's own compaction is off): `lcm_rollup` and `lcm_prune` work as on Claude with the same nudges; the model is sent summary blocks in place of what they cover while the stored conversation stays whole; a request the provider refuses as too long is compacted with a summary by the session's own model, and the turn goes on.
- The record is in `~/.tomo/data/opencode/context`. A damaged record: Tomo tells you, moves it aside (`.broken-<time>`) and goes on with the full conversation. One unreadable at all (a file-system error) is left alone: Tomo tells you and goes on with the summaries it last read.
- The hourly rollup reminders and `tomo lcm` commands do not cover OpenCode conversations.
- Without `groups`, `/summon` is refused while your session is on an OpenCode model, and switching to one is refused while a summon is active.

**Sub-sessions** you start from your DM run on OpenCode when their model is a listed id (`task_spawn`'s `model`, or `subsessions.defaultModel`): same tools, prompt and file guards as on Claude, minus what OpenCode lacks; the same summaries and overflow compaction, without the nudges (a stretch it could not summarize stays as it was); not held by the Claude quota pause; `task_compact` does not apply.

- A group's sub-session cannot start on such a model; one resolving to one anyway (`subsessions.defaultModel`) runs on Claude on the default `model`.
- Not started on such a model when the runtime was not loaded at Tomo's start, nor on an id with a `#variant`.
- With the runtime turned off, a sub-session that never finished a turn runs on the default `model`; one whose turns ran on OpenCode cannot carry its conversation to Claude and ends as failed at the next start. So does one whose OpenCode conversation is gone from OpenCode's database after a finished turn: it is not started over without its history.

**Not installed or not starting**: a turn on such a model is answered with an error saying so and nothing runs; Tomo never falls back to Claude by itself. Install and `tomo restart` (the runtime loads only at start, also for turning `enabled` on), or switch back with `/model`. Packages are in `~/.tomo/data/opencode/runtime`, its data (conversations, sign-ins) in `~/.tomo/data/opencode/state`. `tomo login openai` signs it in to ChatGPT ([commands.md](commands.md#cli)).

### Group chats on OpenCode (`groups`)

With `runtimes.opencode.groups` on, a group runs on OpenCode while its model is a listed id. Only you choose: `/model <provider/model>` in the group (anyone else's `/model` is refused there), `/model <a Claude model>` back; the group keeps a conversation on each side. A group's sub-sessions still run on Claude. A group summoned into your DM is answered by that session on OpenCode when it is on a listed model, with the [shared prompt](permissions-and-privacy.md#private-memory-and-group-turns) picked for each model call, no reload.

A group's turn on OpenCode keeps Claude's rules: the same file guards decide each tool call (`memory/private/`, other groups' folders and Tomo's state stay closed), and its shell runs in the same macOS sandbox (on any other system a group's shell is refused, as on Claude). Differences: [permissions-and-privacy.md](permissions-and-privacy.md#group-chats-on-opencode). Turn `groups` off and restart (or switch the group back) to return: with it off, a group override naming such a model is ignored with the startup warning.

## Context management (LCM)

Instead of lossy auto-compaction, long conversations are rolled up into hierarchical summary blocks (daily → weekly → monthly → yearly), so old context degrades gracefully. Anything compacted out stays searchable with `recall_conversation`.

- `nudgeAtPct` (default 70): Tomo is prompted to prune bulky tool results or run a rollup; re-arms once usage drops below `nudgeResetPct` (default 60).
- `blockSpawnAtPct` (default 80, never below `nudgeAtPct`; `0` or `100` off): no new background subagent until compacted (a compact waits for running background tasks, so a stream of new ones would hold it off). Running agents, `SendMessage` to them and foreground subagents are unaffected; the block lifts once usage is back under.
- `forceCompactAtPct` (default 95, never below `blockSpawnAtPct`; `0` or `100` off), or a turn ending on "Prompt is too long": Tomo compacts the session itself. It stops background work (recorded and resumed after, as after a restart), prunes tool results, and if not enough summarizes the oldest days with a separate call to `forceCompactModel` (default `"sonnet"`) that sees only those days; a day whose text cannot be summarized (too long for the model, refused) is archived with a one-line placeholder (still searchable). When the summary model is unavailable (usage limit, outage), nothing is archived: Tomo tells you once and tries again after the limit resets, or after 30 minutes when the reset time is not known (meanwhile that conversation's scheduled jobs, heartbeats and other automated turns wait; your own messages still go through); a summary that fails several times in a row for no known reason is archived in the end. Its size is an estimate: refused as too long again right after, the next run takes the conversation to fill the whole window and summarizes more. The session gets a note; you get one message (for a group, only its name).
- `groupCompactStyle`: hierarchical rollups (`"lcm"`, default) or SDK auto-compact (`"sdk"`) for group chats.
- `tomo lcm` has the manual tools ([commands.md](commands.md#cli)).

What compaction moves out is appended to `data/sessions/_archive_<sdkSessionId>.jsonl`, which `recall_conversation` searches. Recall reads only text, so once a day Tomo blanks the base64 bytes of every image in archives not written for `archiveImageStripDays` days (default 14; `0` off). The block stays with `"data": ""` and `"tomo_stripped": true`; text is untouched; archives of linked sessions (and unlinked ones not yet expired) are never touched. Originals of images you sent stay in `memory/incoming-images/`. `tomo sessions strip-images --dry-run` shows the saving (a real run from the CLI needs Tomo stopped: only the daemon knows which sessions it holds live).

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
    project-files/<id>/       # A project's folder of files, shown on its page (web: the Study's Project files page; groups can't read or write it)
    shelf/                    # The Shelf: what Tomo made for you, one file each, in one level of folders at most (web and iOS Shelf tab; groups can't read or write it)
    secrets/                  # Harness-managed credentials (e.g. MCP OAuth tokens, mode 0600)
    .claude/skills/           # Agent skills
  data/
    tomo.db                   # SQLite database (+ -wal/-shm): pending prompt notes, what you did by hand in the app until Tomo has read it (owner_actions), questions with options put to you (owner_questions), scheduled tasks (cron_jobs), sub-session tasks, the durable inbox. `tomo db check|dump|export`
    cron/jobs.json            # Placeholder only: the old jobs file, imported into tomo.db (renamed .migrated-<ts>)
    todos/                    # Todo store (todos.json + done.ndjson)
    sessions/                 # Transcript logs and session registry
    inbox.jsonl.migrated-<ts> # The old durable inbox log, kept after its import into tomo.db
    running-agents.json       # Subagents running right now (for crash recovery)
    subsessions.json          # Left by an older version (the sub-session tasks are in tomo.db); ignored
    permissions/              # Group permission request log
    pet.json                  # Virtual pet state
    push-devices.json         # Phones that get notifications: push token and encryption key (0600). Not in backups: the app registers again
    summons.json              # Active group summons
    web/tool-images/          # Pictures tools returned, for the web chat (30 days, 200 MB at most). Not in backups
    startup.json              # How the last start went: each channel up or down and why (read by `tomo start` / `tomo status`)
    usage/YYYY-MM.ndjson      # Usage ledger: estimated cost and tokens per turn, per model
    usage/backfill.ndjson     # History from before the ledger started (written by 0.17 and older)
  logs/
    tomo.log                  # Daemon logs (size-rotated: tomo.log.1, tomo.log.2.gz, …)
    activity.ndjson           # Activity log (with metrics enabled)
```

- **Backups**: `tomo backup`, to `~/Backups/tomo`. A consistent snapshot of `tomo.db` (`VACUUM INTO`), not a copy of the live file; a restore checks it before swapping anything in.
- Seven days are kept; `"backup": { "retentionDays": 14 }` or `TOMO_BACKUP_RETENTION_DAYS` changes that (1 to 3650; any other value is a config issue).
- `"backup": { "dir": "/Volumes/External/tomo-backups" }` (absolute or `~/`; no `$VARIABLES`) moves them; `create`, `list`, pruning and `restore` all use it. Point it at a folder you created on the disk, not the mount point. It is never created and never falls back to the default: missing (its disk not mounted), a mount point, not a writable directory, inside `~/.tomo` or the workspace, or the setting (or `config.json`) invalid, and `tomo backup` exits with an error naming it.
- `data/opencode/` (the optional OpenCode runtime and its ChatGPT sign-in) is left out of a backup, and a restore keeps the one on the machine (a copy inside a backup is not restored, and the restore says so). On a new machine run `tomo runtime install opencode` and `tomo login openai` again.
- `data/claude/` (Claude Code, where Tomo had to download it) is left out too, and downloaded again after a restore.
- Keep `data/` on a local disk: SQLite's WAL mode does not work on network or cloud-synced folders. If `tomo.db` fails its startup check, Tomo leaves it untouched, keeps notes in memory and tells you; `tomo stop && tomo db repair && tomo start` copies it aside and starts a fresh one.
