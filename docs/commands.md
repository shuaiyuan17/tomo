# Commands

Two surfaces: the `tomo` CLI on the machine running the daemon, and slash commands you send in a chat.

## CLI

```bash
tomo init              # Set up private chat with Claude, Gemini or ChatGPT. Offers to install OpenCode for Gemini and ChatGPT. Stop Tomo before changing provider.
tomo login --profile primary   # Sign in to one of the configured Claude Code accounts (experimental)
tomo login             # Sign Tomo in to Claude (the same login /login makes in a DM)
tomo login openai      # Sign the optional OpenCode runtime in to ChatGPT (opens a browser; --device: a link and a code; --logout: sign out). Signing in or out needs Tomo stopped; --status only reads the stored sign-in and works while Tomo runs.
tomo config            # Interactive settings (authentication, model, owner, channels, groups)
tomo start             # Start in background (daemon); waits until each channel is up or says why it is not
tomo start -f          # Start in foreground (for dev)
tomo stop              # Stop the daemon
tomo restart           # Restart the daemon
tomo restart --reason "..."  # Restart and tell the agent why afterward
tomo status            # PID, uptime, each channel's state, and why the last run ended if it failed
tomo web               # Print the private link to the web UI (--open: open it in the browser)
tomo web --tailscale   # Share the web UI with your devices (Tomo for iOS) through Tailscale Serve; asks first
tomo doctor            # Check the Claude login, channels, imsg and its permissions, owner, autostart, last failure, MCP servers, plugins, skills; one-line fix for each problem (changes nothing)
tomo watch             # Live mission-control TUI (activity feed, vitals, log tail)
tomo logs              # View logs (pretty-printed)
tomo logs -f           # Follow logs live
tomo sessions list     # Show active sessions
tomo sessions clear [key]  # Unlink one session (or all sessions); refused while Tomo runs (send /new in the chat instead)
tomo sessions strip-images [--dry-run] [--days N]  # Blank image bytes in old compaction archives (daily in the daemon)
tomo cron              # Manage scheduled tasks (add / list / edit / enable / disable / remove / run <id>)
tomo todo due          # Print todos past their review date (max 3; prints nothing when none are due)
tomo todo list         # Print every open todo
tomo memory status     # Last 14 days of the daily memory pass (done / skipped and why / failed), memory writes and what the nightly check made of them, the weekly upkeep, whether the check is in shadow or acts, open / parked / waiting-for-you findings, the check backlog, edits made outside the memory tools, the re-check of old content, how the findings of those 14 days ended (fixed / dismissed / still open) by lens, writes missing from the ledger, core sizes against budget, topic files without a description (read-only)
tomo memory checks [--all]  # The nightly memory check's findings still to be handled, in full, with their status and on how many days they were shown; --all adds the closed ones and how they were closed (they quote private memory; read-only)
tomo memory verify [--dry-run]  # Run the nightly memory check once now (the outside-edit scan, the changes, the re-check of old content); --dry-run prints only the size of tonight's input and counts
tomo continuity        # Manually trigger a continuity heartbeat
tomo lcm               # Context tools (stats / blocks / compact / search / prune-tools / daily · weekly · monthly · yearly rollups)
tomo backup            # Back up all Tomo data (create / list / restore <date>)
tomo db check          # integrity_check of ~/.tomo/data/tomo.db, schema version, row counts
tomo db dump [table]   # Print a table's rows (--json); no table lists them
tomo db export <store> # Write a store back to its pre-SQLite file for a rollback (pending-notes, inbox, cron; Tomo stopped)
tomo db repair         # Copy a damaged tomo.db aside and start a fresh one (Tomo stopped)
tomo runtime install opencode  # Download the optional OpenCode runtime (pinned versions, about 360 MB) into ~/.tomo/data/opencode/runtime, also offered by tomo init; does nothing when it is already there (--force: install again, with Tomo stopped: a running Tomo may have it loaded). The pinned tree includes a prebuilt library with LGPL-licensed FFmpeg code (from @opentui/core), and `npm audit` reports advisories in it.
tomo runtime status    # Say whether it is installed, and which version
tomo runtime remove opencode   # Delete the installed packages (with Tomo stopped)
tomo update            # Update Tomo to the latest version and restart
tomo autostart check   # Compare the installed macOS LaunchAgent with what this version would install
tomo autostart reinstall  # Rewrite the LaunchAgent and reload it (restarts Tomo)
tomo uninstall         # Stop Tomo and remove the login item (keeps your data)
```

## Chat commands

These are answered by Tomo itself, without a model call. In a group, only the owner's commands count: anyone else's slash command is not run, gets no reply (not even a refusal) and never reaches the model, since the group may hold another person's bot that the command was meant for. Replies follow config `locale` (`"en"` or `"zh-Hans"`; unset is English); the command names and reply syntax stay the same in every language. Telegram's command menu is English by default and Chinese for clients set to Chinese.

| Command | Description |
|---------|-------------|
| `/new` | Start a new conversation (resets session). A turn still running is stopped, not run again. In a group summoned into your private conversation it resets nothing and says to send it in your private chat |
| `/rewind [N]` | Return to before the last N recorded user messages (default 1; owner's private DM only) |
| `/model` | Switch model (Claude aliases or direct model IDs; in your private DM, and in a group with `runtimes.opencode.groups` on, also a `provider/model` id listed under [`runtimes`](configuration.md#other-agent-runtimes-runtimes)) |
| `/restore` | Restore `config.json` from `config.json.bak` and restart |
| `/login` | Refresh Claude login from the owner's private DM (`/login cancel` aborts a pending login) |
| `/mcp` | Show external MCP health; `/mcp login <server>` starts per-server OAuth (owner DM only) |
| `/status` | Show session info (model, channel, message count) |
| `/s` | Sub-sessions (when `subsessions` is on; owner's Telegram or iMessage DM): `/s` lists them, `/s s3` (or `/s 3`) shows one, `/s s3 <message>` talks to it, `/s s3 stop` / `start` / `done` / `model <name>` |
| `/tasks` | List this chat's running tasks and the last 5 finished today (`/tasks all`: all of today). `/task` works too |
| `/todo` | List this chat's open todos; `/todo add <text>`, `/todo done <id>`, `/todo drop <id> [reason]`, `/todo all` |
| `/cost` | Show current-session cost for 1d / 7d / 1mo; in the owner's DM, also the total of all sessions and tasks |
| `/usage` | Show Claude subscription usage limits (5-hour and weekly windows + reset countdowns), including every account when [several profiles](configuration.md#several-claude-code-subscriptions-experimental) are enabled |
| `/pet` | Check Tomo's pet's mood, growth stage, and stats |
| `/summon` | (groups) Pull your main DM session into this group temporarily |
| `/dismiss` | (groups) Hand the group back to its own Tomo session |
| `/pause` | (groups) Ignore ordinary messages in this group (not read, not remembered) until `/resume`; slash commands, including `/resume`, still work |
| `/resume` | (groups) Lift a `/pause` |

### `/rewind`

In the owner's Telegram or iMessage DM, `/rewind` branches the conversation before the most recent recorded human message; `/rewind 3` goes back before the last three. All later context is omitted from the new branch. If the chosen message arrived while a tool call was still running, the rewind goes back to the end of the previous complete turn instead, and the reply quotes the message it rewound to. Send your edited request afterward.

No model call or automatic retry is needed, so the command also works after an API refusal. If a turn is still running (for example, stuck after a refusal), `/rewind` stops it first; the stopped turn is not retried and sends nothing more, and anything queued for the conversation runs afterwards on the rewound context.

It does not undo tools, file changes, messages already sent, or persistent memory. Tomo's chat transcript stays intact; the original SDK session follows the normal 30-day unlinked-session retention. Only human messages with recorded provenance in the current context can be selected; compacted or older messages without provenance cannot. Use `/new` to start fresh when that history is unavailable. Rewinding does not guarantee that a subsequent request will be accepted.

### `/tasks`

`/tasks` (or `/task`, any case; `/tasks@yourbot` in Telegram groups) lists what the chat runs, as the line above the message box does in the web UI (subagents, background shells, monitors, workflows; watchers left out), one plain-text line each — every running task, then the five that ended most recently today (✗ marks a failure). `/tasks all` lists every task that ended today.

Your DM shows your own session's tasks, after the sub-sessions that are working or waiting for you (never in a group). A group shows only that group's own tasks, never your DM's or another group's — except in a summoned group, where you (the owner) get your own session's list, since the summoned turns run there: it goes to your private DM, and the group sees only "Sent to your DM." It reads the web UI's task board, so it needs the web UI enabled (`web.enabled`, on by default); history starts when Tomo starts. In the web chat itself, `/tasks` is ordinary text (the line is right there).

### `/s`

With sub-sessions on (`subsessions.enabled`, see [configuration](configuration.md#sub-sessions)), `/s` in your own Telegram or iMessage DM lists your sub-sessions and `/s s3` shows one (the `s` may be left out everywhere: `/s 3`). `/s s3 <message>` sends that task a message; replying to one of its `[s3 · …]` messages does the same. `/s s3 stop` cancels it, `/s s3 start` starts a queued one now even past `maxRunning`, `/s s3 done` clears a finished task's "Needs you" once you've done what its report asked (sending it a message does too; `/s s3 done 2`, as `/s s3` shows it, clears only report 2's ask, so a newer report that arrived meanwhile still needs you; a bare `done` means report 1; a task that needs you is not cancelled by `stop`; use `done`), and `/s s3 model <opus|sonnet|fable>` changes its model from its next turn. Only an exact `stop`, `start`, `done` or `model <name>` is a command, so `/s s3 stop the deploy` is a message to the task. Commands answer without a model call. A message to a task that has ended or doesn't exist reaches your main conversation instead, with a note. In groups and the web chat, `/s` is ordinary text.

### `/todo`

`/todo` answers in plain text: what is waiting on you first, then the first ten of Tomo's own, then a count of the rest (`/todo all` lists everything, including what waits on someone else). `/todo add <text>` adds an item waiting on Tomo, with the text as both title and next step (your items are never refused by the open cap, but they count toward it). `/todo done t-12` and `/todo drop t-12 [reason]` close one.

Your DM sees every item. A group sees only its own items (and only your `/todo` counts there); in a summoned group your full list goes to your private DM and the group sees only "Sent to your DM.". See [Todos](todos.md).

### `/summon` and `/dismiss`

`/summon` in a group routes that group's messages into your main `dm:` session, so Tomo answers with your full personal context. Only you can summon, and only your own session. The messages arrive tagged `[group "Title"] Sender:`. Nothing posts to the group by itself: a group-facing reply is an explicit `send_message` direct call, and plain output goes to your private DM (or is `NO_REPLY`). While summoned, the group's turns stay under the [group privacy bar](permissions-and-privacy.md); a background task still [starts when you wrote in the turn](permissions-and-privacy.md#starting-a-task-while-a-group-is-summoned). A group whose policy limits which memory it sees cannot be summoned.

`/dismiss` hands back. A summon also ends after `summonExpiryMinutes` (default 60; `0` never expires) of group inactivity. Expiry is noticed when the group's next message arrives, so the "handed back" notice is posted then. `/status` in the group shows an active summon. Summons are kept in `~/.tomo/data/summons.json` and survive a restart.
