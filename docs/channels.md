# Channels, sessions and groups

## One owner, one conversation

Tomo works for one person, the **owner**. Every owner DM — Telegram, iMessage and the web UI — lands in one session, `dm:<owner.name>`, and Tomo replies on whichever channel you last used.

- The owner's session is created up front (by `tomo init`, or on first start), so a channel connected later (`tomo config` → Owner / Channels) joins it instead of starting a new one.
- **Admission fails closed.** Only DMs from the owner's handles are answered. Anyone else gets no reply and no session; Tomo logs one line per sender per hour. A channel with no allowlist is not open.
- iMessage handles are compared in a normal form, so `+1 (555) 555-0123` and `iMessage;-;+15555550123` match.
- `owner.name` is the session id and never changes; set `owner.displayName` for what Tomo should call you.
- `tomo config` → **Owner** shows your session id (read-only), display name, Telegram IDs and iMessage handles. Enabling iMessage in `tomo config` → Channels asks for your handle; going without one needs an explicit confirmation.
- Older configs with `identities` keep working: one identity is read as the owner (same session). With several, `web.ownerIdentity` (or else the first) becomes the owner and Tomo warns at startup; the others' sessions are left untouched but their DMs are not answered. Their cron jobs keep firing into those sessions and deliver to that person's last chat (a job whose session has no reply target is skipped with a warning); `tomo config` → Owner → **Convert legacy identities** lists them and offers to disable them.

Sessions resume across daemon restarts (Claude Agent SDK session resume). `/new` starts fresh; unlinked sessions are kept for 30 days before cleanup.

What each channel is tested to do end to end, and what is not covered: [channel-journeys.md](channel-journeys.md).

## Group chats

- Each group chat gets its own isolated session, and groups are off until activated: send the secret passphrase (`tomo config` → Group chats) in the group, which adds it to the channel's `allowlist`. The allowlist only lists groups; DM entries in it are ignored. `tomo config` → Channels → **Groups** lists activated groups.
- Group turns never see your private memory and run Bash in a sandbox — see [Permissions and privacy](permissions-and-privacy.md).
- `/summon` temporarily routes a group into your own DM session; `/pause` makes Tomo ignore a group until `/resume`. See [Commands](commands.md#chat-commands).

## Telegram

Needs a bot token from [@BotFather](https://t.me/BotFather).

- DM and group chat support
- Typing indicators with keepalive and error backoff
- Image/photo support (sent to Claude as vision input)
- Group chat defaults to mention-required (only responds when @mentioned or replied to); per-group passive listen mode is opt-in via `channels.telegram.passiveGroups`
- Videos, round video messages, GIFs and voice messages are [kept by path](#files). Telegram lets a bot download at most 20 MB: a larger one is announced with its size, so Tomo can ask for it another way
- Markdown rendering with plain-text fallback
- Inbound reactions reach Tomo worded like iMessage tapbacks (`[reacting to: "…"] [tapback: love]`). In a group Telegram sends them only when the bot is an admin.

## iMessage

Uses the local [imsg CLI](https://github.com/openclaw/imsg) on a Mac signed in to iMessage, enabled with `channels.imessage.provider: "imsg"`. No external server: Tomo spawns two `imsg rpc` children, one for the inbound watch stream and one for sends and other mutations (so a blocked mutation lane, `-32004`, is cleared by restarting only the second), and the Tomo process needs **Full Disk Access** (advanced features additionally need `imsg launch`).

- DM and group chat support, with image attachments; any other file, a long video included, is [kept by path](#files)
- Contact name resolution from Mac contacts
- Group chat observes all messages and only responds when relevant (replies `NO_REPLY` to stay silent)
- Inbound tapbacks and built-in reply context; message editing is gated on a live macOS selector probe

Only the bound handle's DMs are answered, and only when they arrive over iMessage: a text message (SMS) or RCS message is ignored even from your own number, since anyone can send one that claims it. In a group, such a message is still read, but it never counts as yours (`/summon`, approving a request). iMessage groups need the group secret (or an explicit `allowlist` entry with the group's chat GUID). Setting it up, including which Apple ID to use: [imessage-setup.md](imessage-setup.md). Configuration: [configuration.md](configuration.md#imessage).

## Files

A file the model cannot take inline (a video, a zip, a PDF over 32 MB, a picture over 50 MB) is kept under `~/.tomo/workspace/memory/incoming-files/<date>/`, and Tomo is told its path, size and type. Off with `saveInboundFiles: false`.

- **Size**: up to 2 GB from you, 512 MB from a group. One group chat can store at most 2 GB a day.
- **Free space**: a file is refused, with the reason, when keeping it would leave less than 10 GB free (20 GB for a group), or 5% (10%) of the disk where that is less. Files of 32 MB or less only need a tenth of that.
- **iMessage**: the file is cloned out of Messages' folder where the disk allows it (APFS, same volume: instant, no extra space), else copied. One still downloading is waited for in the background, up to 20 minutes, and follows in a message of its own; if it never arrives, Tomo is told so. A restart of Tomo ends the wait without a word, so ask for the file again if one is still missing after that.
- Nothing here is deleted automatically.

## Web UI

The optional local web chat (on by default, `127.0.0.1:9465`) is the owner's DM session; groups are read-only there. It also has the Tasks panel, the Study (memory, context, cost, cron, todos, model) and Tomo's 3D home. See [web-ui.md](web-ui.md).

## People registry

Tomo keeps person records at `~/.tomo/workspace/memory/people/*.md` — canonical name, aliases/nicknames, per-channel handles and an optional IANA `timezone` in frontmatter, freeform notes below. Group messages are annotated with the sender's resolved name, and handles auto-bind the first time a sender's display name matches a record — you only ever refer to people by name. When a sender has a time zone, their local time is shown alongside the message timestamp. Records meant for your eyes only live under `memory/private/people/` and never enter group chats. Tomo maintains the registry itself via the `list_people` / `upsert_person` tools.
