# Config file reference (`~/.tomo/config.json`)

Prefer editing via `tomo config` (interactive TUI). This reference is for reading/verifying values or scripted edits. **Manual edits require `tomo restart` to take effect.** Chat `/model <name>` writes `sessionModelOverrides` and applies to that session without a restart.

Before direct edits, copy `~/.tomo/config.json` to `~/.tomo/config.json.bak`. Chat `/restore` restores that backup over `config.json` and restarts Tomo.

## Full example (every supported field)

```json
{
  "model": "claude-opus-5-5",
  "city": "Seattle",
  "continuity": false,
  "continuityIntervalMinutes": 55,
  "continuityScript": {
    "path": "~/bin/tomo-continuity.sh",
    "timeoutMs": 30000,
    "maxOutputChars": 8000
  },
  "groupSecret": "tomo-a1b2c3d4",
  "owner": {
    "name": "alice",
    "displayName": "Alice",
    "telegram": ["123456789"],
    "imessage": ["+15551234567"]
  },
  "channels": {
    "telegram": {
      "token": "123456:ABC-DEF1234ghIkl-zyx57W2v...",
      "allowlist": ["-1001234567"],
      "passiveGroups": ["-1001234567"]
    },
    "imessage": {
      "provider": "imsg",
      "allowlist": ["any;+;chat0123456789"]
    }
  },
  "sessionModelOverrides": {
    "dm:alice": "claude-opus-5-5"
  },
  "litellm": {
    "mode": "chatgpt-subscription",
    "baseUrl": "http://localhost:4000",
    "apiKey": "sk-tomo-local"
  },
  "mcpServers": {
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
  },
  "plugins": [
    "~/my-plugins/deploy-tools",
    "code-reviewer@claude-plugins-official",
    { "path": "./relative/plugin", "skipMcpDiscovery": true }
  ],
  "lcm": {
    "nudgeAtPct": 70,
    "nudgeResetPct": 60,
    "groupCompactStyle": "sdk",
    "dailyFreshTail": 32
  }
}
```

## Field reference

| Field | Type | Allowed values / notes |
|---|---|---|
| `model` | string | Claude model IDs/aliases, or a LiteLLM `provider/model` name such as `chatgpt/gpt-5.5`. Default model for every session. |
| `effort` | string | Optional. `"low"`, `"medium"`, `"high"`, `"xhigh"` or `"max"`: the reasoning effort every session starts with. Unset = the SDK uses the model's default. On a Claude model without effort support, or without that level, the CLI downgrades it (`max` runs as `high`) or sends none; it is not sent to a LiteLLM `provider/model`. **Read at session start only** — `tomo restart` (or a `/model` switch, which restarts that session) applies a change. |
| `city` | string \| null | Any city name (e.g. `"Seattle"`). Used for weather in continuity pings. `null` or missing = no weather. |
| `continuity` | boolean | `true` / `false`. Enables periodic proactive heartbeats. Off by default. |
| `continuityIntervalMinutes` | number | Optional. Minutes between scheduled continuity heartbeats. Default `55`; minimum `1`. Ignored for manual `tomo continuity` triggers. |
| `continuityScript` | string \| object \| null | Optional script run once per scheduled continuity heartbeat and manual `tomo continuity` trigger before the prompt is sent to Tomo. Use a string path (`"~/bin/tomo-continuity.sh"`) or `{ "path": "...", "timeoutMs": 30000, "maxOutputChars": 8000 }`. Relative paths resolve under `~/.tomo`; `~`, `$VAR`, and `${VAR}` expand. The script runs as the Tomo OS user with `TOMO_CONTINUITY=true`; stdout/stderr are appended to the heartbeat prompt and capped separately by `maxOutputChars`. Non-zero exits, missing files, and timeouts are passed to Tomo as script status instead of aborting the heartbeat. |
| `groupSecret` | string \| null | Passphrase users send in a group chat to activate Tomo there. `null` disables group chats entirely. |
| `channels.telegram.token` | string | BotFather token (`123456:...`). Required to enable the Telegram channel. |
| `channels.telegram.allowlist` | string[] | ACTIVATED GROUP chat IDs (negative, as strings). Groups only: DM entries here are ignored — only the owner's DMs are answered. Sending `groupSecret` in a group adds it here. A channel with no allowlist has no active groups. |
| `channels.telegram.passiveGroups` | string[] | Telegram group chatIds (negative IDs as strings) where Tomo should listen to every message — no `@mention` required. Tomo decides via `NO_REPLY` whether to respond. iMessage groups are always passive regardless of this list. |
| `channels.imessage.provider` | string | `"imsg"` — the only backend, and required to enable the iMessage channel. Omit the key to leave iMessage off. Tomo needs Full Disk Access; advanced features (tapbacks, typing, unsend, rename, threaded replies) also need `imsg launch`. |
| `channels.imessage.cliPath` | string | Optional path to the `imsg` binary. Default: `imsg` resolved from `PATH`. |
| `channels.imessage.dbPath` | string | Optional chat.db path forwarded to `imsg rpc --db`. |
| `channels.imessage.allowlist` | string[] | ACTIVATED GROUP chat GUIDs (`any;+;chat…`). Groups only: phone numbers / DM GUIDs here are ignored — put the owner's handle in `owner.imessage`. |
| `owner.name` | string | The one person Tomo works for. Lowercased, it IS the session id `dm:<name>` that every owner DM (Telegram, iMessage, web) shares — never change it on an existing install (history, cron jobs and model overrides are keyed by it). |
| `owner.displayName` | string | Optional: what Tomo calls the owner. Safe to change. |
| `owner.telegram` | string[] | The owner's Telegram user IDs. Only these get DM answers on Telegram. |
| `owner.imessage` | string[] | The owner's iMessage phone numbers (E.164, `+15551234567`) or Apple ID emails. Only these get DM answers on iMessage. |
| `identities` | array | Legacy, read-only for compatibility: one identity is read as the owner; with several, `web.ownerIdentity` (else the first) is. Do not add or edit it — write `owner`. `replyPolicy` is ignored: replies go to the channel the owner last used. |
| `sessionModelOverrides` | object | `{ sessionKey: modelId }` — per-session model override, takes precedence over top-level `model`. Keys are session keys (`dm:alice`, `telegram:12345`, etc.). Written by `/model <name>` for the current chat and by the `tomo config` Sessions menu. |
| `sessionEffortOverrides` | object | `{ sessionKey: effort }` — per-session `effort`, takes precedence over top-level `effort`. Same levels and keys as above. Edited by hand only. Moves with the session when a legacy owner session is adopted into `dm:`. The web Model page shows each conversation's effective effort and its source. |
| `litellm.mode` | string | Optional mode label. `"anthropic-compatible"` (default) is a generic proxy; `"chatgpt-subscription"` is the tested OpenAI/ChatGPT subscription path through LiteLLM. Also settable with `TOMO_LITELLM_MODE`. |
| `litellm.baseUrl` | string | Optional LiteLLM proxy base URL, e.g. `http://localhost:4000`. When set, Tomo still uses Claude Agent SDK but sends SDK model calls to the proxy via `ANTHROPIC_BASE_URL`. |
| `litellm.apiKey` | string | LiteLLM proxy key sent as `ANTHROPIC_API_KEY`. This is the proxy key, not an Anthropic key. For ChatGPT subscription models, LiteLLM owns the OAuth device flow and token storage. |
| `maxTurns` | number | **Deprecated, ignored.** Turns are not capped (main session or sub-session); an old config that sets it (or `subsessions.maxTurns`, or `TOMO_MAX_TURNS`) still starts, and the log warns once at startup. Safe to delete. |
| `steering` | boolean | Optional. Default `true`. User messages that arrive while a turn is in flight bypass the per-session queue and are injected at the next tool-call boundary. If the current turn has no boundary left, the message runs as a follow-up turn. Cron, continuity, and other system-originated turns still queue normally. Set `false` or `TOMO_STEERING=false` to keep mid-turn messages queued behind the active turn. |
| `showThinking` | boolean | Optional. Default `false`. Deliver the model's `thinking` content blocks to the chat alongside its reply, each prefixed with `💭`. Purely a content-block-type decision — outbound text is never pattern-matched. When the flag is OFF the SDK runs thinking `display: "omitted"`, which leaves thinking blocks empty, and any thinking block is dropped — not delivered, not recorded in the transcript. When a NON-EMPTY one is dropped (an empty one is the normal case and is ignored), what happens next depends on what follows it: if the model then ships a `text` block, nothing more is done; if it makes a tool call, the model is told after that tool batch that its last message did not reach the user, so it can write one as its reply (never on a sub-session, whose text is not delivered by design); if the turn simply ends on the dropped block, the harness runs one follow-up turn saying the same, delivered to the same chat (not for silent housekeeping/heartbeat turns, steered-in messages, or such a follow-up turn itself — at most one repair per dropped block). A turn whose only content was a dropped thinking block is silent rather than sending the "I'm not sure how to respond" fallback. Also settable with `TOMO_SHOW_THINKING`. **Read at session start only.** The flag also sets the SDK's thinking `display` (`omitted` when off, `summarized` when on), and that is fixed when the session spawns — changing it mid-session takes effect on the next session, so run `tomo restart` to apply it now. |
| `mcpServers` | object | External MCP servers keyed by server name. Supports stdio (`command`, `args`, `env`), HTTP (`type: "http"`, `url`, `headers`), and SSE (`type: "sse"`, `url`, `headers`). Environment variables like `${HOME}` expand in `url`, `headers`, `env`, and `args`. |
| `mcpServers.<name>.oauth` | object | Optional harness-managed OAuth for HTTP/SSE MCP servers. Supports `authorizationServer` (optional; omitted = discover from the MCP server), `clientId` (optional if dynamic registration is available), `scopes`, `tokenStoreKey`, `redirectUri`, and `clientName`. Tokens are stored outside agent context in `workspace/secrets/mcp-oauth.json` (`0600`). |
| `plugins` | array | Claude Code plugins loaded into every session. Entries: local plugin-root paths (`~/x`, `./x` — relative resolves against `~/.tomo`), CLI-installed refs (`name` or `name@marketplace` from `claude plugin install`, resolved via `~/.claude/plugins/installed_plugins.json` at session spawn), or `{ "path"\|"name", "skipMcpDiscovery" }` objects. Shape errors refuse startup like any config field; resolution failures (uninstalled, deleted, ambiguous) log a warning and skip the entry. |
| `groupShellAllowlist` | string[] | Optional. Group session keys (`telegram:-100…`, `imessage:any;+;chat…`) whose Bash calls skip the `sandbox-exec` wrapper and run unsandboxed, as in the owner's DM — also while that group is summoned into the owner's session. The `Read`/`Grep`/`Glob`/`MEDIA:` guards for `memory/private/` still apply. Only for groups the owner fully trusts. |
| `mcpAllowedTools` | string[] | Auto-allowed external MCP tools. If omitted, Tomo defaults to `mcp__<server>__*` for every configured external server. Set this to narrow tool access, e.g. `["mcp__github__list_issues"]`. |
| `memory.storeGuard` | string | `"enforce"` (default), `"warn"` or `"off"`. Direct file writes to `memory/**/*.md` (Write/Edit/MultiEdit/NotebookEdit, shell redirections and writers, subagents included) are refused, allowed with a log line, or not checked. Memory is written with the `memory_*` tools; `incoming-*` attachments are not affected. |
| `lcm.nudgeAtPct` | number | Context-usage % at which the harness nudges the agent to run `tomo lcm daily`. Default `70`. Lower = compact earlier and more often. |
| `lcm.nudgeResetPct` | number | Hysteresis reset threshold — the "already nudged" flag clears once usage drops below this %. Default `60`. Must be less than `nudgeAtPct`; invalid values fall back to defaults. |
| `lcm.groupCompactStyle` | string | `"lcm"` (default) or `"sdk"`. `"sdk"` lets the SDK auto-compact group sessions; `"lcm"` opts groups into the same hierarchical LCM flow as DMs (disables SDK auto-compact and fires all three harness nudges: 70% daily, 80% safety net, and the periodic rollup runner). DMs always use LCM regardless. |
| `lcm.dailyFreshTail` | number | Number of most-recent raw user/assistant events kept outside today's daily rollup so mid-day compacts don't wipe warm short-term texture. Default `32`. Counts SDK events (one tool round = multiple events), not user-typed messages. Set to `0` to compact every event into today's block. Past days are always compacted in full regardless of this value. |

## ChatGPT subscription via LiteLLM

For `litellm.mode: "chatgpt-subscription"`, the matching LiteLLM proxy config should include:

```yaml
environment_variables:
  CHATGPT_DEFAULT_INSTRUCTIONS: >-
    Follow the instructions supplied in this request.

model_list:
  - model_name: chatgpt/gpt-5.5
    model_info:
      mode: responses
    litellm_params:
      model: chatgpt/gpt-5.5

litellm_settings:
  drop_params: true

general_settings:
  master_key: sk-tomo-local
```

Start it with `litellm --config ~/litellm-chatgpt.yaml`, then set Tomo's model to `chatgpt/gpt-5.5`. If LiteLLM rejects system messages, use a build with ChatGPT system-role normalization. Tomo uses streaming Anthropic `/v1/messages`, so non-streaming LiteLLM test requests can still fail while Tomo works.

## Requirements and overrides

- **At least one channel must be configured** — either `channels.telegram.token` or `channels.imessage.provider: "imsg"`. Startup fails otherwise.
- **Env vars override file values** where they exist: `TELEGRAM_BOT_TOKEN`, `IMESSAGE_PROVIDER`, `IMSG_CLI_PATH`, `IMSG_DB_PATH`, `CLAUDE_MODEL`, `TOMO_LITELLM_BASE_URL`, `TOMO_LITELLM_API_KEY`, `TOMO_LITELLM_MODE`, `TOMO_CITY`, `TOMO_CONTINUITY`, `TOMO_CONTINUITY_INTERVAL_MINUTES`, `TOMO_WORKSPACE`, `SESSIONS_DIR`, `HISTORY_LIMIT`, `TOMO_STEERING`.
- `workspaceDir`, `sessionsDir`, `historyLimit` are env-only — they're not read from the JSON file.
