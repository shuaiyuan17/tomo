# Changelog

## Unreleased

- **The web UI shows what Tomo really sent you**: a picture or file Tomo sent to your chat in Telegram or iMessage is copied for the web UI so your conversation there shows it too. That copy was judged a second time, by rules of its own, after the file had already reached you, and when the two disagreed the web UI showed "no longer available" for something you had received. A file that was delivered is now copied as it was delivered, with no second check; the check before sending is unchanged. A file sent in the web chat itself, and a file one of your tasks hands back, are still checked as before (never private memory, Tomo's own state or a sign-in file). When a copy cannot be made (the file is gone or too large), the log now says so with the reason.
- **Where the web UI keeps those copies**: they were in your workspace (`memory/outgoing-images/`), which a group's turn can read. They are now in Tomo's own data (`data/web/outgoing/`), which no group reads. At its next start Tomo moves the existing copies there, checking each one before the old one is removed; if it is stopped part-way it goes on at the next start, and meanwhile every older message still shows its picture or file. Backups include the new place.
- **"No longer available" in the web UI**: the placeholder for a sent picture or file the web UI no longer has said "Image (no longer available)" even for a PDF or another file. It now says "Attachment (no longer available)".
- **Pictures and files Tomo sent, missing from the web UI**: when the files your instruction files (`CLAUDE.md`) import could not be counted (more than 2,000 of them, or a workspace too large to look through yet), groups lose their shell and file tools, as intended. The same state also made the web UI refuse to keep its copy of every picture and file Tomo sent you, in your own conversation and from your own tasks, so each showed as "no longer available" although it had reached your chat. Your own turns are no longer judged by what a group may not write: their copies are kept as before. Private memory, Tomo's own state and sign-in files are still never copied, and a group's turn is still refused while that state lasts.
- **Notices about a space are in that space**: when Tomo had something to tell you about one of your spaces without asking the model (it compacted the space's full conversation itself, could not, or kept a failed turn's error out of it), the notice went to your private chat in Telegram or iMessage, naming the space by its id. It now appears in that space's own conversation in the web UI and the iOS app, as a message from Tomo, as a notice put in your own conversation for the app does: it is there after a reload, and waits there while the page is closed. A registered phone gets a notification for it; your chats get nothing, unless Tomo cannot write the notice into the space, in which case it comes to your private chat as before, naming the space by its name. A notice there about a space's full conversation no longer suggests `/new` or `tomo lcm` commands, which a space cannot use, and a notice about a space's OpenCode summary record names the space instead of calling it your conversation. A failed turn you started in a space already showed its error there, and still does. Notices about Tomo itself (a start, a file it cannot read, the config, an MCP server) still come to you as before.
- **A warning in a reply's notification on your phone**: when a reply to a message you sent from Tomo for iOS had a line shaped like an incoming message ("[Telegram ...] Alex: ..."), the app showed it under Tomo's warning that such a line is not a real message, but the notification on your phone showed the line without the warning. The notification now carries the same warning ahead of it.
- **A reply in Tomo for iOS that ends with Tomo saying nothing more**: when Tomo answered a message you sent from the app and then ended its turn with `NO_REPLY` (the word the model uses to stay silent), what it had written reached the app but your phone did not ring. It now rings, with those words, as any other reply does; a picture or a file with no words rings with the phone's fixed line. A turn that says nothing at all still rings nothing.
- **No plan mode in Tomo's sessions**: the Claude CLI offered its plan-mode tools, and a session that entered plan mode stayed there for the rest of the turn: its file edits were refused, and so was its request to leave plan mode, while shell commands still ran. Sessions are no longer offered these tools: they run without permission prompts, and leaving plan mode asks for one nobody is there to answer.
- **Paths that name a file by number (security, macOS)**: macOS opens a path that names a file by its volume and inode, and no check can tell where such a path leads. Tomo's checks now refuse one wherever they guard a place: agent profiles' `denyPaths`, direct writes to memory notes, the to-do store and `tomo.db`, and a sub-session's writes to `memory/`; an agent profile's write roots never take one. The Claude CLI's file tools already refused these paths; a shell command did not.
- **Agent profiles' write roots (security)**: a subagent held to `writeRoots` could write outside its roots through links inside one: Tomo resolved the links one way, and the system opened the file another. A write is now taken only when every way of resolving its path lands inside a root. The memory tools check where a write lands the same way. Writes inside a root, through links that stay inside, are unchanged.
- **Agent profiles' write roots, read both ways (hardening)**: a subagent's write is taken only when its path lands inside a root read both ways: as the kernel walks `..` after a link, and tidied first. The Claude CLI tidies a file tool's path before Tomo sees it, and a shell command is judged as the kernel reads it, so neither exposed a difference; a runtime that hands over the path as written would have.
- **Writes spelled through a missing folder and `..` (hardening)**: Tomo's checks on direct writes to memory notes, to the to-do store, and to `memory/` from a sub-session now judge a path like `missing/../name` both ways it can be read: as the kernel walks it, and tidied first. The Claude CLI tidies a file tool's path before Tomo sees it, and the shell finds nothing at `missing/..`, so neither exposed a difference; a runtime that hands over the path as written would have. The group checks already refused these spellings.
- **Memory notes written around the memory tools**: a memory note (a `.md` file under `memory/`) is meant to be written only with the memory tools, which keep the memory index and the group checks in step. A shell command that wrote a note through a link whose own name was not a note's got through. Each place a write lands is now judged by its own name, so a note is recognised however it is reached. The Claude CLI's file tools were not affected: they hand Tomo the tidied path and do not write through a link named as the last part of it. The check now holds without relying on that.
- **A file tag shown as code at the start of a reply**: a line starting `MEDIA:` (or `STICKER:`) indented four spaces or by a tab is code, the model showing the tag rather than using it, and Tomo sends it as words. When such a line opened a reply (or a task's answer), the reply was trimmed before it was read, the indent was lost, and the file was sent. Tomo now reads a reply as the model wrote it: the line goes out as words, and no file is sent.
- **Harness framing in a message Tomo sends, edits or puts in a group's title**: a reply has a line of the harness's own framing cut from it before it reaches you (a `<system-reminder>` tag, a role marker such as `user[...]`, `_end_of_dialog_`), with everything after it. A message sent with `send_message` in direct mode, an edit (`edit_message`) and a group's new title (`rename_group_chat`) went out with that line. They now get the same cut, and the model is told that part was cut, so it knows what you received. A text that is nothing but such framing is refused, and nothing is sent, edited or renamed. A title in the shape of an incoming message's marker is refused too, since a title has no room for the warning a message gets.
- **Focus after closing a dialog in Safari**: Safari does not focus a button you click, so when you clicked to open a picture, a file preview, a confirmation (pausing or deleting a scheduled job, deleting a file) or another dialog and then closed it, the keyboard was left at the top of the page rather than on the button you had clicked, as it is in other browsers. Focus now goes back to that button, without a focus ring.
- **Coming back to the web chat on a phone**: when you came back to the web UI after a while away on an iPhone or iPad (Safari suspends a page in the background), after going back to it with the browser's Back button, or once its connection came back after being lost, the messages that had come meanwhile faded and slid in one after another as if they were arriving then. They are now simply there, as they already were after a tab switch on a computer; what comes after that comes in as ever.
- **A message Tomo was working on when it restarted**: when Tomo was stopped or restarted (`tomo restart`, an update) while it was still working on your message and had sent nothing yet, the next start told the model that something had been sent after your message and to check before answering again, so it could take your message as answered and leave it. It is now told that nothing was sent, and answers.
- **A notice that quotes a file path, in the web UI**: when a notice to you was put in the conversation for the app or web UI (`proactiveDelivery`) and a line of it started with `MEDIA:` (an error quoting the path of a picture), the conversation showed that line as a missing attachment ("no longer available") in place of the words. It now reads as words (`MEDIA - /path`), in the chat too.
- **Edits Tomo makes to its own messages**: `edit_message` sent its new text as written, so an edit to `NO_REPLY` (the word the model uses to stay silent) replaced the message with that word, and an edit with a line shaped like an incoming message ("[Telegram ...] Alex: ...") went out without the warning a reply or a sent message gets. An edit to `NO_REPLY` is now refused (the model is told to unsend the message instead), and such a line gets the same warning.
- **An error that quotes a file path**: when a turn failed with an API or Claude CLI error that had a line starting with `MEDIA:` (an error quoting the path of a picture), the chat showed the line as written, and the web UI's conversation showed it as a missing attachment ("no longer available") in place of the words. The line now reads as words everywhere (`MEDIA - /path`), as it already did when the error came under a reply it cut short. No file was ever sent.
- **A reply cut short by a crash is not answered again from the start**: when Tomo was killed (a crash, the machine losing power) after a reply had reached you in Telegram or iMessage but before the turn ended, the restart's catch-up turn was told nothing had been sent, and could answer your message again from the beginning. Tomo now notes, before it sends a reply, that one is going out; after such a restart Tomo is told you may already have it, in whole or in part, and goes on from where it was cut off, or asks whether the reply arrived. Still the case: the cut-short reply is not in Tomo's own history, so the web app shows your message with no reply until the catch-up turn answers, and Tomo's search and recall do not find it.
- **A message a restart cut short, on an install from before 0.10.0**: while your old per-app private chat had not yet been folded into your one conversation (the fold is put off when Tomo cannot save it at that moment), a message of yours that a restart cut short was not answered until you wrote again. It is now answered at the next start, as in your one conversation.
- **`/new` in a summoned group**: while a group is summoned into your private conversation, `/new` typed there reset the group's own session, which the summoned conversation does not use, and answered "New session started" while the conversation went on unchanged. It now resets nothing and says that this conversation is your private one, so `/new` belongs in your private chat (or `/dismiss` the group first).
- **Stop a group's turn from the web**: a group's conversation in the web UI shows when Tomo is working there, and offers Stop, as your own conversation does. Stop is yours alone: the group's members still have none. The group's conversation stays read-only otherwise. A stopped turn of a group with strict delivery no longer gets a reminder turn for the reply it left unsaid.
- **A reply your app refused twice**: when Telegram or iMessage refused a reply, and refused it again when Tomo sent it once more (a bot you had blocked, Messages signed out), you heard nothing until you wrote again. You now get a short notice on your other app, if it is up: which app refused the reply, and that the conversation in the web UI holds it (when the web UI is on), or that you can ask for it again. The notice never carries the reply itself, and comes once per reply. A reply in a group that was refused twice is told to you in private, naming the group. With no other app up, nothing changes.
- **The web app's manifest in Safari**: the web UI's security policy did not allow its own manifest (`manifest.webmanifest`, which gives the app its name, icons and full-screen look when added to the Home Screen or the Dock), and Safari, which reads it as the page opens, refused it. It is allowed now.
- **New messages in the web chat on a busy page**: when the page was busy just as a message or a reply's next block came in (a long reply being drawn, a slow phone), its fade could stop short and jump to the end. It now plays to the end however late its first frame comes. And a message that came while the tab was in the background could still fade in when you came back at the very moment it was put on screen; it is now simply there, as any other that came meanwhile.
- **A task's question after a restart**: when a restart cut short a task's first turn just after it called `task_finish`, and the task then took up a message, reopened itself and asked a question (`task_ask`), the next restart forgot the question: the task went back to work as if it had never asked, and was sent its brief again. A task waiting for an answer now still waits for it after a restart.
- **A task's messages after a failed save and a restart**: when the result of a task's turn could not be saved, the task was about to be told, on its next turn, that it may already have acted on the messages that turn carried. If it was paused before then (the usage window at its limit, for example) and Tomo restarted, it got those messages again as if they were new, and could repeat what it had done. It is now told they may have been seen.
- **Session list writes**: when the lock that keeps the daemon and a `tomo` command from writing the session list at the same time could not be created, the write went ahead without it and could undo the other's change. It now fails with the error instead, as it does when the lock is busy.
- **iMessage, first messages after installing**: if Tomo's connection to Messages restarted (or Tomo itself did) before it had seen any message, an iMessage sent during the restart was never answered. Tomo now remembers where it started reading and picks such a message up.
- **Telegram replies sent twice**: when Telegram answered a send with a server error (a 502 while it is having trouble) after carrying it out, Tomo took it as not sent and sent the reply again. A server error is now treated as "may have arrived", as a timeout is: Tomo does not send that part again, a photo's caption is not sent again as text, and the conversation records the part as not known to have arrived, so Tomo does not take it as said. The cost: a reply that really failed on a server error is not tried again. A notice to you is the exception: one whose send failed in any way, a server error or a timeout included, is also sent to your other app if it is up, so you may get it twice rather than not at all.
- **A scheduled job turned off while it runs**: `tomo cron list` and the web showed a next run for it once the run ended, though it would not run. It now shows none until you turn it on again.
- **Reliability**: when Tomo was killed at the exact moment it recorded that a conversation's Claude Code session had changed, the conversation could lose its link and start fresh at the next message (Tomo's own transcript was kept). The change is now written in one step.
- **Old conversations that could not be deleted**: when a conversation's 30 days after `/new` were up but its Claude Code file could not be deleted (a locked file, a folder Tomo may not write), Tomo forgot it anyway and the file stayed on disk for good. Tomo now keeps track of it and tries again at the next start.
- **History when your chats were first unified**: on an install from before 0.10.0, when your per-app private chats were folded into your one conversation and the disk could not answer for the old chat's history file at that moment, the conversation went on under the new name without that history, which stayed under its old name. Tomo now leaves the old chat as it is and tries again later, so the history comes along.
- **Paused and summoned groups after a power cut**: `data/pauses.json` and `data/summons.json` are now flushed to disk when written, so a power cut just after `/pause`, `/resume`, `/summon` or `/dismiss` no longer leaves an empty file.
- **A damaged list of paused groups**: when `data/pauses.json` could not be read (a power cut just after a `/pause`, an edit by hand), every group you had paused was read and remembered again, and only the log said so. Tomo now leaves the file as it is and tells you at start what happened and how to fix it. It reads the file only at start, so this holds until Tomo restarts with the file fixed. Until then no group is answered: a group message that arrives meanwhile is ignored, as in a paused group, unless you `/resume` that group (until Tomo restarts). Group messages that were waiting from before that start, and late answers owed to a group, are kept, not answered and not dropped, and come after a start that can read the file, if they are not too old by then. **Behaviour change**: with a damaged file, groups you never paused are not answered either until you `/resume` them or fix the file.
- **`/pause`, `/resume`, `/summon` and `/dismiss` that could not be saved**: when Tomo's `data` folder could not be written (a full disk, a folder made read-only), the command answered as if it held, and a restart quietly undid it: a dismissed group's messages ran in your private conversation again, and a paused group was read and remembered again. The command now says, after its answer, that the change could not be saved and holds only until Tomo restarts, and Tomo saves it again with the group's next message once a minute has passed, so the change lasts once the folder is writable again. When the file itself (`data/pauses.json` or `data/summons.json`) could not be read at start, the command says instead that nothing is saved to it until it is fixed and Tomo restarts.
- **Group file tools are faster**: before a group's Read, Write or Edit, Tomo checks the path against every place a group may not reach, the files your `CLAUDE.md` files import among them, and it looked up each of those paths one folder at a time on every call. A path with no link on the way is now looked up in one step, and a Read no longer looks up what only a write needs. A call costs about a third of what it did in a typical workspace (about 11 ms before), and about a fifth for a write and a tenth for a read with 300 `CLAUDE.md` files (about 200 ms before); the memory tools' and `upsert_person`'s check of the same files is faster too. What a group may read and write is unchanged.
- **A web UI that is not reachable no longer reads as up**: when the web UI's port was taken by another program, or the installed package had lost the web UI's files, `tomo start` said Tomo was running, the startup report called the web channel up, and the web link answered nothing (or a 404 for every page). The web channel is now reported up only once the web process serves the page. Otherwise `tomo start` says the web UI is not reachable, why, and what to do (another `web.port`, a reinstall, or a `web-token` Tomo cannot write), and prints no link; `tomo doctor` says the same; and when Telegram or iMessage is up and the web UI is still down 10 seconds later because its port is taken or its files are missing, you are told there, once per outage (also when its first try had only been slow, as on a busy Mac at login, and a retry then found the port taken). Tomo still starts, even with the web UI as its only channel, and keeps trying in the background: the web UI comes up by itself once the port is free or the files are back. **Behaviour change**: a web process without the UI's files no longer starts, so the iOS app and Tailscale pairing, which go through the same process, are down too until you reinstall Tomo (`npm install -g tomo-ai`) or run `npm run build` in a checkout; it then comes back without a restart. `tomo doctor` also says when the install is missing, or cannot read, the web UI's files or its `defaults` folder (a start without the defaults is logged too).
- **Stopping or restarting Tomo**: on a Mac, Tomo could stall for a fraction of a second, and for seconds on a busy machine, as it stopped watching the home scene's folder and the `tomo continuity` trigger: closing a file watcher there blocks until macOS answers. Tomo looks at those files once a second instead, on every system, and stops at once. A change to the home scene or its pictures shows within about a second, and `tomo continuity` starts a heartbeat within about a second.
- **Credentials in Tomo's environment (security)**: the Claude CLI behind each conversation took Tomo's whole environment, so variables meant for something else reached it: with several subscriptions, a profile's conversations kept a dozen of the CLI's credential variables nobody had decided on (`CLAUDE_API_KEY`, `CLAUDE_CODE_API_BASE_URL`, the inference-gateway and OIDC-federation variables, a Claude Code remote session's tokens). Every credential variable the CLI reads is now decided once, in one list. No conversation, nor the memory check, the summarizer, the usage refresh or `/login`, gets another API key, bearer token or extra request headers (`ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_CUSTOM_HEADERS`), base URL, sign-in address or local model socket (`ANTHROPIC_UNIX_SOCKET` sent every model call, with your login, to whatever listened on it), an inference gateway, the address or token of one of the CLI's side services, or what a Claude Code session, runner or launcher hands the programs it starts (Tomo started from inside one no longer ties its conversations to it; some of these variables made the CLI stop at start). A profile's conversations also leave out the CLI's token, account, federation and cloud-provider variables; conversations on the default login still follow them (`CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK` and the like) when they are in Tomo's environment. Proxy and certificate settings still pass. Your Claude login and an API key set with `tomo config` (or `ANTHROPIC_API_KEY`) work as before. See [Configuration](docs/configuration.md#authentication).
- **Group sandbox (security)**: a group could write a file that one of your `CLAUDE.md` files imports with `@path` (for example `@notes/style.md`), and your own conversations then read its words as your instructions. Such a file is no longer a group's to write or create, by the file tools, the shell, the memory tools or `upsert_person`, wherever the importing `CLAUDE.md` is in the workspace or above it, including what an imported file imports in turn. Reading it is unchanged, and a group with full access or `unsandboxed` is unaffected. **Behaviour change**: a group that edited such a file is refused; edit it from your own chat. A `CLAUDE.md` inside `node_modules`, a Python virtual environment or a cache folder is not looked at. An import you add to a `CLAUDE.md` that is already there counts at once, for the file tools and for any command a group starts after it (one already running keeps what it began with); a new `CLAUDE.md` in another folder counts within about ten seconds. A large workspace is looked through in the background, so many folders (a group could make them) cost no group its tools; past a million folders, a look longer than two minutes, or if your instruction files import more than 2,000 files or cannot be read, groups get no shell and no file tools, and you are told once why, where most of the folders are, and what to do. A group can no longer save a memory file named `CLAUDE.md` or `AGENTS.md` (in any case or spelling the disk treats as the same), and a person named Claude gets a record by another name, since your sessions read such a file as instructions.
- **Out of quota with tasks running**: while the subscription's limit was used up, Tomo tried every few minutes to read what its tasks had reported, and each failed try, as well as each scheduled job, heartbeat and message, put another copy of all the unread reports into the conversation, until it was too long to go on. Tomo now waits for the limit to reset (sooner if the account works again before that; when nothing says when it resets, it tries after 15, 30 and 60 minutes, then every two hours), and a turn after a failed one only names the reports already in the conversation. When it cannot be sure they are there (after a restart, a compaction, `/new` or `/rewind`, or when the Claude CLI was killed), it still puts them in again in full. When the API is in trouble rather than out of quota (overloaded, say), Tomo tries a few times in the first ten minutes, then less often: after 15, 30, 60 and 120 minutes, then once an hour while a task's report is unread; the notice about the failure says so.
- **Rate limits that are not your plan's limit**: every "too many requests" error from the API was treated as your subscription's usage limit: the private notice for a failure kept out of a chat said "usage limit reached, wait for the usage window to reset", and a group whose message failed was answered late at a guessed time (15 minutes to 2 hours). Only your plan's own limit (the one the Claude CLI marks, or that names a reset time) is treated that way now. A short rate limit, an overloaded API (529) and a server error are told to you as temporary trouble: Claude Code has already retried them, up to 10 times. A group's message that addressed Tomo and failed on one of those now gets one more try about 10 minutes later (before, a 529 or a server error got none); if that try meets the same trouble, there is no other. The notice says whether such a try is coming, or that Tomo will not run the turn again (the message stays in the conversation for the next turn, and a scheduled job follows its own schedule). The nightly memory check also counts your plan's limit as trouble on Claude's side, as it already did other limits, so the night fails at the first session that meets it rather than after two.
- **Reliability**: when the Claude CLI was killed within about a tenth of a second of starting a new conversation (its first message in a new chat, a group's first message, a new task), before it had saved anything, Tomo's one retry tried to pick up the conversation the CLI never saved, and your message failed with "Something went wrong". The retry now starts a new conversation with the same message, once. Tomo also has the CLI save each message as soon as it arrives (`CLAUDE_CODE_EAGER_FLUSH`), so this window is closed for the message itself; a tool call made in the same fraction of a second can still be lost from the conversation, and the retry's note tells the model about it as before.
- **The Claude CLI's own scheduler is off (security, behaviour change)**: the CLI's `CronCreate`, `CronList` and `CronDelete` tools are no longer offered in any conversation; Tomo's scheduled tasks are the scheduler. A durable job made with the CLI's tools was kept, its prompt included, in the workspace's `.claude/scheduled_tasks.json`, where any group's conversation could list it, read it and cancel it, and the CLI ran it in whichever conversation was open in that workspace, a group's too. **Jobs already in that file stop running**, in every conversation. The file is left where it is, untouched, and groups can no longer read it. To keep one, read its `cron` and `prompt` in that file and ask Tomo to schedule it, or run `tomo cron add --name <name> --schedule "<cron>" --message "<prompt>" --session <key>` (`dm:<your name>` for your own chat); then delete the file if you like.
- **A conversation too full to compact**: when a conversation's context was full and Tomo's own compaction could not shrink it, scheduled jobs, heartbeats, sub-session reports and system notices kept being sent into it every few minutes. Each was refused as too long within seconds, and each refused attempt could still be charged for the whole conversation. Tomo now holds those automated turns instead of running them, and tells you once, with what to do (`tomo lcm prune-tools` and `tomo lcm daily` on that session, or `/new`). Your own messages still go through. You hear it at most once an hour per conversation. The held turns run, in order, once a message gets through again, after `/new`, when the conversation moves to OpenCode, or once a later compaction (Tomo's own retry, `tomo lcm` by hand, `/rewind`) lets one of them through and it works; a scheduled job whose time passed too long ago meanwhile is skipped, with the same notice as after a restart, and heartbeats held meanwhile run once, with what the newest of their scripts printed (about 4,000 characters at most; the rest are counted). Then you hear, in one line, that it fits again, how many paused turns ran and how many jobs were too late (not when you ended it yourself with `/new` or `/rewind`); that line starts the hour again, so if it fills up again right after, you hear it up to an hour later. A group's late answer after a usage limit waits for the same moment instead of being lost. While a group's own conversation is held, its chatter that nobody addressed to Tomo is recorded in the transcript but makes no model call; a message that mentions Tomo or replies to it still runs. iMessage has no mentions, so there every group text counts as addressed: such a group gets at most one turn every 5 minutes while its conversation is held, and what is written in between is not lost: it waits and is answered together, in the order it was written, in the next turn: at the end of those 5 minutes, or at once when the conversation fits again. A message of yours there is not made to wait: it is answered at once, with what was waiting before it. Held turns do not survive a restart, except scheduled jobs, which stay due, and turns already kept on disk to run after one: if Tomo stops while turns are held, it tells you once which kinds were dropped.
- **Messages from a group's turn (security)**: anyone in a group could have Tomo send a message to a chat outside your groups: from its Telegram bot to a group Tomo is not allowlisted in, a private chat with someone else or a Telegram channel, or from your own iMessage account to any phone number or email. On a turn a group has a part in (its own chat, summoned into yours, its scheduled jobs and background turns, an `unsandboxed` group's), `send_message` now reaches only you and your allowlisted groups, in direct and delegate mode; anything else is refused with one message that does not say which chats exist. Messages between your groups, and everything your own turns send, work as before. **Behaviour change**: a group's turn that relied on messaging someone else directly is refused; ask from your own chat instead. See [Permissions and privacy](docs/permissions-and-privacy.md#private-memory-and-group-turns).
- **Forced compaction of a session that stays too long**: Tomo estimates a conversation's size, too low for text full of ids, paths and hashes, so it could stop at "54%" while Claude went on refusing the session, or find "nothing could be compacted". Refused again after such a run, Tomo now takes the conversation to fill the window, scales its estimate to that and summarizes the oldest days until it fits. When the summary model is unavailable (usage limit, outage), those days are no longer archived without a summary: Tomo tells you once, holds the conversation's automated turns as for a conversation too full to compact (your own messages still go through), and tries again by itself once the limit resets, or after 30 minutes when the reset time is not known. A run that changes nothing now logs why.
- **Stop just as a reply finishes**: when the reply finished while the Claude CLI was still answering your Stop and the CLI then refused it, the web chat said "Could not stop it. The message will still run." of a reply that was already over, sometimes while Tomo recorded the message as stopped (a scheduled job as interrupted). Stop now says it stopped when the message was recorded stopped, and that nothing was left running otherwise.
- **Web app**: Chinese next to Latin letters or digits gets a thin gap, as in print (the text itself is unchanged); the reading font no longer moves lines as it first loads; and a task plan's done steps open in line with the rest.
- **Videos in the web chat**: a video Tomo or you sent (`.mp4`, `.m4v`, `.mov`, `.webm`) plays where it stands in the conversation, full screen too, instead of only downloading; one the browser cannot show is still a file card. And a file, picture or video Tomo sent with `send_message` as the first thing in the message showed as its path (`MEDIA:/…`) in the web chat; it now shows as any other attachment, in messages already sent too.
- **Spaces in the Chinese interface** are called 空间 everywhere; the sidebar heading, the new-space button and a few notes still said "Space".
- **Pictures sent over iMessage without words**: the web chat drew an empty bubble under them, for the invisible character iMessage puts in the text where a picture sits. It is dropped now.
- **Shelf in the web app**: the list stands in two columns where there is room for them.
- **Two follow-ups in quick succession**: a message sent just as Tomo started on the message before it (itself sent while Tomo was replying) was counted as part of that reply, and its own answer, which came after, was sent as if no message had asked for it. Tomo now goes by what the Claude CLI says each turn started with, and each message gets its own answer.
- **Messages sent while Tomo is replying**: when the Claude CLI took such a message into the reply in progress without repeating it back word for word (or at all), Tomo kept waiting for a separate answer that never came, and the message failed after the live-session timeout (10 minutes by default), closing the CLI. Tomo now goes by the CLI's other signs that it took the message (that it started on it, or a reply naming it), and the message is answered as part of that reply.
- **Stop when the Claude CLI crashes**: pressing Stop just as the Claude CLI crashed or was killed, before it answered, made Stop say it could not stop the message; a message whose reply had not started yet then ran from the start on a fresh CLI, its tools a second time, and one whose reply had started failed with an error. The message now ends stopped, every Stop the CLI had not answered says so, and it is not run again; a message you sent into that reply goes with it, and a background report you stopped is not reported as failed. When the CLI had refused each Stop, or answered by keeping the message, a crash with nothing of the reply sent still runs it again. Once Stop has said it stopped the message, a crash after that ends it stopped, with no error notice, even if more of the reply arrived in between.
- **Links to Shelf files with spaces in their names**: `[Plan](shelf://My plan (1).pdf)` showed as plain text in the web chat, and went to iMessage and Telegram as written, without the file. A `shelf://` path may now have spaces and paired parentheses in it; Tomo is also told to write a space as `%20`.
- **`/new`, `/rewind` and cancelling a task during a quota check**: with switching between subscriptions on, when a message failed on a rate limit before any work and Tomo was checking the account's usage to decide whether to send it again on another account, a `/new`, `/rewind` or a task's cancel landing during that check was not seen: the message failed with the rate-limit error, or a fresh Claude CLI was started for it before it stopped. It now ends there, as `/new`, `/rewind` or the cancel ends any other message, and no CLI is started for it.
- **Messages sent while a background task reports back**: when a background command or task finished and the Claude CLI started its own turn to report on it just as you sent a message, the report's words were sent as the start of the answer to your message, and the answer ran the two together (after a Stop, as the answer to a message you sent next). The report now goes where such a report goes when no message is waiting, and your message gets its own answer after it; when the CLI takes your message into the report's turn partway, what it says from there is the answer to your message. Stop pressed while your own message waits behind such a report takes the message back, and no longer cuts the report short; when the CLI will not give the message back, Stop now says it could not stop it, and the message runs after the report. A scheduled job, a heartbeat or a group's message waiting behind a report is not yours to stop: Stop ends the report, and that one runs.
- **Stop in the web chat**: when Stop could not stop the message (the Claude CLI refused, or kept the message to run anyway, or the turn was still starting), the web chat said "Nothing was running to stop." It now says "Could not stop it. The message will still run." The answer of `POST /api/v1/stop` gains `outcome` (`stopped`, `nothing-running`, `still-running`) beside `stopped`.
- **Sub-sessions**: cancelling a task whose turn was about to start (Tomo still checking its MCP servers, or waiting behind a turn the Claude CLI had started on its own) let that turn run to its end afterwards; one still running 30 seconds after the cancel was cut off and then run again from the start on a fresh CLI, so its tools could run twice. A cancelled task's turn now ends where it is, stopped, and is never run again.
- **Messages sent while Tomo is replying**: when the Claude CLI died after it had already read such a message into the reply in progress, the message was run again on its own, as if new, even when the reply was retried with it. Now, when the reply is retried (none of it had been sent) and the CLI had written the message into the conversation, the retried reply covers it: no error, no second answer. If that retried reply fails too, you are told the message went unanswered. When the reply is not retried (part of it had already been sent) or the CLI died before writing the message down, a message from a chat is still answered on its own, once; one sent from the web chat fails with an error, as before.
- **Reliability**: when the Claude CLI was killed by a signal (by the system, say, when memory runs short) before Tomo had sent any of its reply, your message failed with "Claude Code process terminated by signal". It is now sent once more on a fresh CLI that resumes the conversation, as it already was when the CLI exited on its own. A reply that had started to arrive is still not sent again, and nothing is retried once Tomo is stopping (Ctrl-C in a terminal kills the CLI too).
- **Web chat**: a step that read a picture or took a screenshot shows it small under its line, as it was at that moment, and opens it full size. It stays after the file is overwritten or the context is pruned (kept 30 days, 200 MB at most).
- **Stop**: pressed just as a reply finished (its last words already sent), Stop stopped the message you had sent after it instead, which then failed with "Something went wrong". It now says there is nothing left to stop and leaves the next message alone. A Stop the Claude CLI did not answer within 5 seconds no longer throws away a reply that finished in the meantime.
- **Stop**: in the brief moment before the Agent SDK takes a message from Tomo (mostly as a session starts), Stop said it worked, but the whole turn then ran and was only labelled stopped. Such a message is now taken back: it never runs, is not answered again after a restart, and a message sent after it still runs. A Stop pressed a moment later, while the message waited in the Claude CLI behind a turn the CLI had started on its own (a background task's report), cut short that other turn and still ran the message to its end, labelled stopped. The message is now taken out of the CLI's queue: it never runs, and the other turn finishes. When the CLI says the message will run anyway, Stop no longer reports that it stopped it. Pressed just as the CLI took such a message up for its next turn, Stop could leave the conversation waiting with no reply until the live-session timeout (10 minutes by default); it now ends the turn at once when the CLI reports the message dropped. Stop answers within 5 seconds, where it could take 10.
- **Scheduled jobs you stop before they run**: a job you stopped before it had started (still waiting its turn, or waiting in the Claude CLI behind another turn) was reported later as interrupted, "did NOT finish… may have partly run". Nothing is reported for it now: a one-time job stays turned off and listed until you run it again, and a recurring job runs at its next time. A job stopped after it started is reported as before, and so is one whose first try had reached the Claude CLI before the CLI died and the retry was stopped.
- **Shutdown**: a scheduled job or a group's waiting turn that the Agent SDK had not yet taken when Tomo stopped (behind another turn, or while Tomo checked the MCP servers before the turn) was treated as cut short: the job was marked interrupted and never re-run, and the group's turn was dropped. Both are now kept for after the restart. Chat messages were not affected.
- **Group sandbox (security)**: a group could have Tomo write a `CLAUDE.md` or `AGENTS.md` in a subfolder of the workspace, which your own session then loaded as instructions the next time it read a file there. **Behaviour change:** those names (and their `.local` variants) are not a group's to write in any folder, by the file tools or the shell, so a group's shell cannot clone or unpack a project that ships one.
- **Reliability**: a `/restart` whose helper process cannot start no longer takes the daemon down; the browser takeover log and the update-check cache are replaced atomically; a delivery sink that throws while a block is given up on no longer stops a session's close.
- **Browser takeover**: a page that moves within its own site (`login.example.com` to `account.example.com`) no longer stops you to confirm; the address on top follows it. Another site (names on a shared host such as `github.io` count as different ones) or a drop from https to http still asks.
- **Context management**: a rollup or prune is no longer refused for up to 10 minutes after the last background shell was stopped, or after a task's report was read inside a turn already running. A report still on its way holds it as before, a stopped subagent's included.
- **Groups**: `strictDelivery: true` in a group's policy keeps Tomo's reply text out of that group: it speaks there only by calling `send_message`, so working notes written between tool calls can no longer land in the chat. A reply written and never sent gets one reminder turn, then a private notice to you. Off by default.
- **Web API**: a `tool` event says which call it is (`toolUseId`) and, in your own conversation, what the running call does in the words the web chat uses (`title`), for the apps to show instead of the tool's name.
- **Default models are now Claude Opus 5.6 and Sonnet 5.6**: `opus` and `sonnet` (and the unset `model`, `managedAgents.defaultModel`, the forced-compaction and memory-check models) resolve to them; a model id written in the config is kept. Opus 5.6 needs 30-day data retention: on an API organization or workspace with zero data retention it fails with a 400 (the new `managedAgents.defaultModel` too); set `claude-opus-5-5` or `sonnet` there instead. Tomo does not switch models by itself. The forced-compaction summary and the memory check now ask for adaptive thinking on those models, as conversations already did. Agent SDK 0.3.354, which knows the 5.6 models.
- **Sub-sessions**: once a task finishes, the plan steps it never ticked show in grey, not as in progress; reopened, they stay grey until it sets a new plan (plan step `status: "left"` in the web API). Tasks are told to tick each step as they finish it.
- **Sub-sessions**: the newest five reports a later one replaced are kept, read ones too (`pastReports`, with round, time and place in the conversation, in the web API), steps from before a reopen are marked (`earlier`), and a finished task reading what you wrote after its report says so (`answering`).
- **Sub-sessions while a group is summoned**: a task starts without `/dismiss` when a message of yours is in the running turn, in the group or in private; you are told in your private chat, with the whole brief and how to stop it. Without one, the request is put to you, now also on a turn several groups share. See [Permissions](docs/permissions-and-privacy.md#starting-a-task-while-a-group-is-summoned).
- **What you do by hand in the app reaches Tomo**: files deleted or put back on the Shelf, Spaces, scheduled jobs, settings, group permissions, MCP servers, persona files and todos changed there are told to it in one short note on your next turn. What you undid is left out; nothing wakes it, and groups never see it.
- **Todos in the web app**: mark one done or delete it from its row in the Study, with an Undo that puts it back as it was, or pick "Chat about this" to take it to your conversation. The Shelf's "Ask about this" is now called "Chat about this" too.
- **Notifications in Tomo for iOS**: with a push relay set (`tomo config` → Push) and notifications on in the app, what Tomo tells you arrives there when you last wrote from the app or the web UI, encrypted so that neither the relay nor Apple can read it. A push that reaches no phone falls back to your chat. Off until set. See [Notifications](docs/configuration.md#notifications-in-tomo-for-ios).
- **Workspace paths**: with an underscore, a space, a non-ASCII character or a very long path in the workspace path, Tomo looked for its conversations in a different folder from the one the Agent SDK writes, so compaction, rewind and the web transcripts found nothing. The two now agree.
- **Web sidebar**: the context window is now a small ring beside "Your conversations", with its percentage from half full; it opens the figures and Compact. Plan usage moved to the foot of the sidebar, opens upwards, and says so when the week will run out before it resets. The top and the foot stay in place while conversations and spaces scroll. With an API key the plan usage row is gone. Escape in a menu or popover inside the phone drawer closes that alone, not the drawer too.

## 0.19.0 (2026-12-21)

**License change:** Tomo is now under the PolyForm Noncommercial License 1.0.0; commercial use needs a separate license (see `LICENSING.md`). Releases up to and including 0.18.0 stay MIT. Contributions need a CLA (#1081). Includes privacy fixes; upgrading is recommended.

### Features

- **Spaces** (#1137, #1151): named, owner-only web conversations with their own instructions and a small memory of their own; no persona, main memory or other tools.
- **Browser takeover** (#1148): when an automated browser task hits a CAPTCHA or verification step, you operate that tab from the web UI, then hand it back.
- **Sub-sessions** (#1149, #1152): a message to a running task joins it at its next tool call. **Behaviour change:** `task_ask` goes to the main session, which answers or asks you; `attach_owner_message` is removed.
- **Group policies** (#1036, #1043, #1078, #1085, #992): `groupPolicies` sets each group's files, shell, memory, tools, MCP servers, sub-sessions, model and daily budget, also from the Study's Groups page. `groupFullAccess` gives a group the owner's access.
- **Shelf** (#1077, #1124, #1144, #1147): folders, video and PDF preview, multi-select. Files up to 2 GB are kept (#1013, #1014).
- **Voice replies** (#1065, #1069): a private voice message is answered with voice only (`voice.replyTextToo` adds the text). **Behaviour change:** no spoken replies in groups unless `voice.replyInGroups` is on.
- **Two Claude subscriptions** (#953): Tomo switches when one's usage window fills.
- **Nightly memory check** (#984, #986, #989): memory writes are recorded (`tomo memory status`) and reviewed nightly by a read-only session. **On by default** (record-only, on a Sonnet model); turn off with `memory.verify.enabled: false`.
- **Web UI**: settings and cron editing in the Study (#1105, #1109), a Machine page (#1006), persona files under Memory (#1091), cost by model (#1027). `proactiveDelivery` sends background messages to the app (#1067); Antigravity runs as a read-only agent CLI task (#1025).

### Bug fixes

- A one-shot cron job missed by more than its window is skipped and you are told (#1054).
- Telegram keeps videos and GIFs (#1015); bold next to CJK punctuation renders (#1111); `/login` from chat no longer opens a browser on the host (#1031).
- Robustness: unreadable state files are kept, not overwritten; a database from a newer Tomo is refused; a hung tool no longer holds a turn open.

### Security

- iMessage: a DM that did not arrive over iMessage (SMS/RCS senders can be spoofed) is no longer accepted as the owner.
- **Behaviour change:** groups get MCP servers only when their policy lists them (#1043), and their own temp folder instead of `/tmp` (#1045).
- More group paths to the owner's files closed (#1034, #1037–#1039); group permission details go only to the owner (#1008); five web writes gained the owner check (#1055); Claude Code's cross-session messaging is off (#1086).

### Dependencies

- `@anthropic-ai/claude-agent-sdk` 0.3.346 → 0.3.353 (#1046, #1090). `@types/node` pinned to 24.19.5 to match `engines.node`.
- Minor bumps: `i18next`, `minimatch`, `@modelcontextprotocol/sdk`, `radix-ui`, `lucide-react`, `typescript-eslint`; transitive refresh. `npm audit`: 0 vulnerabilities.

## 0.18.0 (2026-12-14)

**Breaking:** Tomo now needs Node.js 24 or newer (#958). After upgrading Node, run `tomo autostart reinstall`. The LiteLLM gateway is removed (#957): a leftover `litellm` config is ignored with a warning, and gateway-only models fall back to the default. Includes privacy fixes for group chats; upgrading is recommended.

### Features

- **OpenCode runtime** (#969–#980): your own DM and its tasks can run on another provider's model. Off by default (`runtimes.opencode`); installed on demand with `tomo runtime install opencode`, signed in with `tomo login openai`.
- **Agent CLI tasks** (#911, #912, #919, #929, #931, #948): a task can run in the Codex CLI over ACP, on your Codex subscription. Off by default; `acp.enabled` turns it on.
- **Voice messages** (#945–#947): transcribed on your Mac (macOS 26+, `voice.language`); a reply to one is also spoken. **On by default**; the spoken reply has no switch yet.
- **Permissions asked in the group** (#943, #944): **Behaviour change:** a group's permission request is posted in the group and answered by the owner's reply to it.
- **Setup** (#843–#849, #894): `tomo doctor`, `tomo login`, web-only setup, an iMessage guide; a channel that fails setup no longer stops the others.
- **Web UI** (#862–#864, #885, #895, #896): a Shelf for files in `<workspace>/shelf/`, file previews, MCP server editing and sign-in, a Skills page, `tomo web --tailscale`. Skills reload without a restart.
- **Grouped iMessages** (#903, #904): text and pictures go out as one message (imsg 0.22+).

### Bug fixes

- iMessage: a hung `/login` no longer stalls incoming messages (#902); messages arriving at the owner's own address no longer loop (#845).
- Interrupted replies are delivered with a cut-off mark instead of lost (#936, #937).
- A failed startup really exits; autostart stops relaunching it (#851, #857).
- `tomo logs` works offline; read commands no longer delete sessions; `--min-size 2k` no longer prunes almost everything (#826, #913).
- Invalid `mcpServers` entries are reported, not dropped silently (#891).
- Web: chat switching, large images and phone layout (#887, #913, #942).

### Security

- Closed four ways a group chat could read the owner's private memory or another group's memory: relative attachment paths (#968), `~` paths in unsandboxed groups (#967), and the sandboxed shell, through other groups' folders (#981) or symlinks (#983). **Behaviour change:** group shells cannot create symlinks.
- A group approval counts only as the owner's reply to the unedited request (#949).
- **Behaviour change:** in groups, only the owner's slash commands run (#938).

### Other

- Removed `tomo usage backfill`, `tomo migrate`, `tomo db export subsessions` and `ownerMessages: "direct"` (#830, #837, #839). `subsessions.maxContextTokens` is unset by default (#935).

### Dependencies

- `@anthropic-ai/claude-agent-sdk` 0.3.337 → 0.3.346 (#901, #934); `@anthropic-ai/sdk` 1.16.0 → 1.19.0 (#941). OpenCode (`@opencode/sdk` 2.5.1) is pinned separately, not installed with Tomo.
- Minor bumps: `vite`, `eslint`, `typescript-eslint`, `i18next`, `lucide-react`, `minimatch`, `tsx`; `motion` replaces `tw-animate-css`. `npm audit`: 0 vulnerabilities.

## 0.17.2 (2026-12-08)

Includes privacy and hardening fixes; upgrading is recommended.

### Features

- **Quick jump** (#809): ⌘K / Ctrl+K in the web UI opens any page, Study tab or conversation.
- **Sub-sessions in chat** (#814): `/tasks` in your private chat starts with the sub-sessions that are working or waiting for you, and `/s 3` works like `/s s3`.
- **Task progress** (#811): the Tasks rail shows how much of a working task's plan is done, and visitors on the Home page grow as their context fills.
- **Better memory search** (#712): `memory_search` matches whole words in any order and shows the best results. **Behaviour change:** journals are searched only with `include_journal`.
- **`lcm_prune`** (#815): Tomo can trim old tool output from its own conversation with a built-in tool.

### Bug fixes

- A message sent during a turn that then fails is no longer lost, and `/new` stops the running turn instead of running it again (#813).
- Compacting a conversation from another session no longer loses its summaries (#820).
- A large memory change no longer restarts the conversation (#818); after a forced compaction, Tomo is asked to save what those days left in memory (#712).
- A failed `tomo backup restore` leaves the workspace as it was; oversized images and documents and stalled Telegram downloads are reported instead of blocking the message (#812).
- A refused shell command now says how to rewrite it (#821).
- Web: no light flash when opening in dark mode, a working cron confirmation, and cleaner activity cards (#808, #814, #816).

### Security

- Stricter separation between group chats and the owner's memory. **Behaviour change:** groups save memory only through the memory tools, whatever `memory.storeGuard` says (#712, #819).
- Hardening in credential requests (#812).

### Other

- The web UI loads faster and redraws less (#810), with clearer loading, empty and error states (#809).
- Unused Claude Code tools are no longer sent with each request (#817). `/loop` without an interval no longer works; use scheduled tasks.

### Dependencies

- Minor bumps: `minimatch`, `radix-ui`, `lucide-react`; transitive refresh. CI: `actions/cache` 4 → 6 (#598). `npm audit`: 0 vulnerabilities.

## 0.17.1 (2026-12-07)

Fixes only; upgrading is recommended.

### Bug fixes

- Cloud task spend is now recorded and shown on its own line in `/cost`, `tomo config` and the Cost page, apart from the estimates. Earlier spend is not backfilled (#802).
- A cloud task always stops and tells you at its spend cap; only what you say after that raises it. One already paused at its cap asks once more (#800).
- Cloud task event times and repeated `task_ask` questions are handled correctly (#797).
- One failing iMessage or unreadable cron schedule no longer blocks the others; you are told when one is skipped or turned off (#801).
- Retries after a session error keep their reply context, and model switches wait for the old process to exit; the pid file check no longer depends on time zone or locale (#799).
- `/rewind` no longer lets a stopped message replay after a restart; session, memory and token files are synced to disk before they replace the old ones (#801).
- Web: large uploads work on slow connections, a finished compact reads as done, and `/screen` drops stalled clients (#802).

### Security

- Hardening fixes in credential handling and cloud task messages (#797, #798).

### Other

- Internal cleanups (#803, #804, #805, #806).

### Dependencies

- Minor bumps: `minimatch`, `radix-ui`, `lucide-react`, `typescript-eslint`; transitive refresh. `npm audit`: 0 vulnerabilities.

## 0.17.0 (2026-12-06)

Includes security and hardening fixes; upgrading is recommended.

### Features

- **Cloud tasks** (#740, #742, #743, #756): a sub-session can run on Claude Managed Agents, billed to your API account with a spend cap per task. It can read listed GitHub repositories and, where allowed, push its own branch and open a pull request. Off by default; `managedAgents.enabled` turns it on.
- **Sub-session control** (#755, #757): finished work is checked against its brief, a running turn can be interrupted with a new message, and large idle tasks can be compacted before their prompt cache expires. **Behaviour change:** a task paused for usage resumes by itself after the reset. **Idle reminders are on by default**; turn off with `subsessions.idleCompact.enabled: false`.
- **Tailscale pairing** (#748, #750): a device signed in to Tailscale as the owner can pair with the web UI without typing the token. **On by default once `web.externalOrigin` is set**; turn off with `web.tailnetPairing: false`, advised on a machine shared with other accounts.
- **Log rotation and disk guard** (#759): `tomo.log` rotates at 50 MB (`logs`), and low disk space is reported. **On by default**; turn the guard off with `diskGuard.enabled: false`. Costs now come from the usage ledger; `tomo usage backfill` adds older days.
- **Archive image cleanup** (#747): image data is removed from inactive compaction archives after 14 days, and cannot be restored; text stays. **On by default**; turn off with `lcm.archiveImageStripDays: 0`.
- **Backup directory** (#754): `backup.dir` moves backups, for example to an external disk.
- **Autostart check** (#758): `tomo autostart check` and `reinstall` find and fix an outdated LaunchAgent, including a Node path that breaks on Homebrew upgrades.
- **Web tasks** (#776, #790, #791): an opened task shows its context usage, last compaction, subagents and background commands; the API can search tasks.

### Bug fixes

- A crash during a conversation's first turn no longer loses that turn (#768).
- A cron job disabled or moved just before its run no longer runs anyway (#779).
- Web history loads however large the archives are (#784) and has no gaps after a reconnect (#783); Study pages no longer show the previous selection's data (#781).
- Faster task lists and history (#737, #780); `task_finish` no longer misses unread messages in three cases (#736).

### Security

- Security and hardening fixes in the web server, the metrics endpoint and sub-session tool handling (#793, #794, #795).

### Other

- The durable inbox moves into `tomo.db`, imported on first start (#745, #746). Before downgrading, stop Tomo and run `tomo db export inbox`.
- Web motion, accessibility and code highlighting polish (#792); message timestamps include the year (#749).
- Faster tests and internal cleanups.

### Dependencies

- `@anthropic-ai/claude-agent-sdk` 0.3.332 → 0.3.337. New direct dependency: `@anthropic-ai/sdk` 1.16.0, exact-pinned, for cloud tasks.
- Minor bumps: `i18next`, `minimatch`, `lucide-react`, `tailwind-merge`, `vite`, `@playwright/test`; transitive refresh. `npm audit`: 0 vulnerabilities.

## 0.16.0 (2026-11-30)

### Features

- **Sub-sessions** (#624, #625, #629, #636, #651, #658): long tasks run in their own background session, survive restarts and report back to the main conversation. Talk to one with `/s` or the web Tasks rail. **On by default**; turn off with `subsessions.enabled: false`.
- **Memory tools** (#685, #686, #693, #697, #698, #733): eight `memory_*` tools with versioned writes, a shared `MEMORY.md` plus `private/MEMORY.md`, and a memory step in the daily and weekly rollups. **Behaviour change:** direct file writes to `memory/**/*.md` are refused; set `memory.storeGuard` to `warn` or `off` to relax it.
- **Forced compaction** (#650, #646): a full session (`lcm.forceCompactAtPct`, default 95) is compacted by Tomo itself; new background subagents are refused past `lcm.blockSpawnAtPct` (default 80). **On by default**; `0` turns either off.
- **SQLite store** (#669, #670, #708): pending notes, cron jobs and sub-sessions move into `~/.tomo/data/tomo.db`, imported on first start; adds `tomo db repair` and `export`. **Requires Node `^22.16.0` or `>=24`.**
- **Resume interrupted subagents** (#623): after a restart, cut-off subagents are resumed, with a cap. **On by default**; turn off with `interruptedAgents.autoResume: false`.
- **Recall** (#682, #696): matches a query's words, not one exact substring; `scope: "all"` searches group chats from the owner's DM.
- **Web chat** (#637, #671, #689, #690, #692, #694): file attachments both ways; Tomo's own tool calls read as activity cards.

### Bug fixes

- Saving a memory no longer restarts live conversations (#621); a power loss no longer wipes session resume links (#619).
- Error notes no longer pile up (#618); a raw CLI API error is no longer sent as a reply (#679); a query timeout keeps the conversation (#730).
- Web: rides out a daemon stall instead of a 503 (#731), a slow web process is no longer killed (#728), iPad keyboard fix (#634).
- Transcript lines that are JSON but not objects are skipped (#639); the update notice handles prereleases (#649).

### Security

- Bash write checks read `>& file`, quoted paths with spaces, `..` and path-qualified commands (#727, #729).
- Group-driven turns use a prompt without private memory and write memory only in their own `groups/<chat>/` folder (#687, #691).
- A sub-session's subagents can't call the task's own tools (#734).

### Other

- **Behaviour change:** the turn cap is gone (#723); `maxTurns`, `subsessions.maxTurns` and `TOMO_MAX_TURNS` are ignored with a startup warning.
- `fable` now points to Fable 5.2 and the `[1m]` model tag is dropped; older ids still work (#667).
- How Tomo works moved from workspace files into code, so existing installs get updates (#662). README rewritten (#711); test and internal cleanups.

### Dependencies

- `@anthropic-ai/claude-agent-sdk` 0.3.330 → 0.3.332.
- New dev deps: `fast-check`, `happy-dom`, `eslint-plugin-react-hooks`. Minor bumps: `i18next`, `lucide-react`, `eslint`, `vitest`; transitive refresh. `npm audit`: 0 vulnerabilities.

## 0.15.0 (2026-11-23)

### Features

- **Todos** (#558, #567, #602): a todo store with three tools, `/todo` in chat and `tomo todo due`; every item names its next step and who moves next. The Study's Todos page reads it.
- **Group sandbox** (#569): **Behaviour change:** group-turn Bash and file tools are deny-by-default (workspace and temp dirs only). Widen a group with `groupSandbox.groups[<key>]`; existing `groupShellAllowlist` entries stay unsandboxed.
- **Permission requests** (#570): a sandboxed group turn can ask the owner for a path on the web card or DM: Allow once, Always allow (revocable) or Deny.
- **Languages** (#579, #581, #582): the web UI, command replies and owner notices in English and Simplified Chinese via `locale` (`en`, `zh-Hans`). Unset, chat stays English.
- **Credential broker** (#506): off by default. With `credentialBroker.enabled`, `request_credential` asks the owner for a secret, keeps it in the keychain and masks it in tool output.
- **MCP status** (#573): `/mcp` and the Study show live connection state, with per-server reconnect; a failed server is retried before the next turn.
- **Home walking** (#590, #595–#597, #603): characters walk round furniture, wander when idle, and `characters.others` adds up to four more.
- **Idle sessions close** (#591): **On by default** after 60 idle minutes; the next message resumes from disk. Turn off with `liveSessionIdleTimeoutMs: 0`.

### Bug fixes

- The `effort` setting now reaches the SDK, plus `sessionEffortOverrides` (#571); `maxTurns: 0` means no limit (#557).
- LCM rewrites are checked with the SDK's loader before publishing (#604, #606), wait for background tasks (#568), and archive a replaced rollup block (#607).
- iMessage sends run in their own `imsg` process, restarted on "Mutation lane blocked" (#605).
- Cron `5ms` no longer parses as five minutes (#614); clearer inbox note after a self-restart (#609).
- Web chat no longer re-renders everything while typing (#575); Telegram typing calls no longer pile up (#576).

### Security

- The credential redaction hook fails closed (#593).
- MCP server configs go over stdin, never argv or disk (#556).
- `zod` 4.6.7 fixes GHSA-mrhx-c7xc-m3w5 (#608).

### Other

- README is now a landing page; reference moved to `docs/` (#574). The Study's Context page and session picker are clearer (#565, #566).
- The system prompt marks the SDK cache boundary, so new sessions reuse the cached prefix (#572); hook and settings failures notify the owner (#594).
- CI takes about half as long (#592); internal cleanups (#576–#589, #611–#613).

### Dependencies

- `@anthropic-ai/claude-agent-sdk` 0.3.325 → 0.3.330. `zod` 4.4.3 → 4.6.7, still exact-pinned; the SDK's bundled zod no longer needs the #359 pin.
- New: `i18next` 27.2.6, `react-i18next` 18.0.3.
- Minor bumps: `grammy` 1.48.0, `typescript-eslint` 8.74.0, `vitest` 5.1.1, `lucide-react` 1.78.0; transitive refresh.

## 0.14.0 (2026-11-16)

### Features

- **Durable inbox** (#481): messages waiting behind a turn are written to disk before the channel is acknowledged, so a crash or restart no longer loses them; the next start answers them. **On by default**; turn off with `inbox: false`. Messages older than `inboxReplayMaxAgeMinutes` (default 360) are not answered late.
- **Interrupted subagents** (#544): after a restart or crash, each session is told which of its subagents and background commands were cut off. Nothing is resumed automatically. **On by default**; turn off with `interruptedAgents: false`.
- **Cost page in the Study** (#545, #546, #547, #548, #551): a usage ledger split by model and a calendar of spend by day, hour and source. `tomo usage backfill` fills in past days.
- **Home** (#524, #531, #536): a low-poly 3D room the agent designs and the web UI draws, with live status. With `city` set, weather is fetched from wttr.in while the page is open.
- **`/tasks`** (#549): lists the chat's running and recent tasks without a model call.
- **Task controls** (#526): stop one task or move it to the background. **Behaviour change:** with the web UI on, Stop on a turn no longer kills the owner session's background agents.
- **Web chat** (#515, #516, #517, #521, #540, #552): turn status, a Stop button, a model picker, read receipts, replies and reactions, any-file attachments, and a phone drawer. Telegram reactions now reach the agent as tapbacks.

### Bug fixes

- Web: long conversations stay fast and first load ships 180 kB of JS instead of 763 kB (#528).
- Web: a visual and accessibility pass (#527); recovery after iOS suspends or discards the tab (#520, #530); scrolling and layout fixes (#518, #519, #522, #523, #532, #541, #550).
- A subagent's model badge shows the model it ran on (#537); the owner's own DM shows tool outputs whole, and Bash globs like `*.md` are no longer misjudged as private (#539).
- An error-shaped response no longer clears pending notes for the next turn (#544).

### Security

- `@file` mentions are disabled in agent sessions, and the private-memory and agent-profile guards fail closed (#542).
- Group sessions no longer load claude.ai connectors (#543).
- The SDK's own auto memory is off; Tomo's memory is the only one (#538).

### Other

- `npm run web:gallery` screenshots every UI surface and state for review (#529).

### Dependencies

- `@anthropic-ai/claude-agent-sdk` stays at 0.3.325. New web build deps: `three` 0.187.0, `@shadcn/react` 0.3.1.
- `zod` stays pinned at 4.4.3 (#359), so `npm audit` reports GHSA-mrhx-c7xc-m3w5 (fixed in 4.6.6).
- Minor bumps: `vite` 8.3.8, `@playwright/test` 1.65.0, `typescript-eslint` 8.73.0; transitive refresh.

## 0.13.0 (2026-11-14)

### Behaviour changes

- Group and summoned turns can no longer use `Monitor`, `Workflow`, `CronCreate`, `ScheduleWakeup` or `RemoteTrigger`; use sandboxed Bash, a foreground subagent or `schedule_create` instead (#464).
- A cron run cut off by a restart, crash or kill is **never re-run automatically**. One-shots are parked (disabled), recurring jobs are recorded as `interrupted`, and the owner gets one DM listing them and any slots missed during downtime. This replaces the one-shot retry from 0.12.0 (#463).
- A cron run that produces no text is recorded as `empty`, not `ok` (#502).
- A turn that ends with no text is silent (logged as a warning) instead of sending "I'm not sure how to respond to that." (#502).
- A failed reply block is no longer recorded as delivered. It is re-sent once only when the channel shows nothing went out; otherwise it is marked not delivered, unknown or partially delivered (#462).
- Contact records match iMessage handles with the same strict normalizer as config and allowlists (E.164 numbers, `tel:`/`sms:`/`mailto:` dropped). Stored values are not rewritten and still match when unambiguous (#480).
- The web UI calls the agent by its own name: `agent.name` in config, else the Name line in `IDENTITY.md`, else "Tomo" (#512).

### Features

- **Web UI redesign** (#483, #498, #500, #509): Tailwind v4 and shadcn/ui, a serif face for replies, subtle motion, and an app icon.
- **Tasks rail** (#482, #485, #492, #495, #497, #505): running subagents and background shells; open one to read its transcript or output, with tool runs folded and the Brief pinned; upcoming cron jobs below. Resizable.
- **The Study** (#489, #491): TODOs, memory, context, cron, MCP and config in one read-only panel (`memory/private/` is never shown). Cron jobs can be paused, resumed or deleted, with confirmation.
- **Plan usage card** (#487) shows the Claude subscription's usage windows; a **Compact button** (#494) asks the agent to compact, disabled while tasks run.
- **Screen** (#496): a read-only live view of the Mac's display in a floating window, captured only while the session is unlocked and never written to disk. **On by default on macOS** for the owner; it goes away with `web.enabled: false`.
- **Images** (#493, #511, #513): channel and agent images show as thumbnails and iMessage reply quotes as cards; attach images by button, drag and drop or paste (unavailable when `saveInboundImages` is off).
- **Inline tool calls** (#510): folded in the chat, with a jump-to-latest pill.
- **Queued messages and steering** (#488): a sent message shows at once as Queued, Sent or Joined; in the owner DM it joins a running turn. Requests interrupted by a restart are marked and can be resent, never re-run.

### Bug fixes

- A leftover background-task result after a resume no longer ends the owner's request and loses the real reply (#502).
- An Enter that confirms an IME candidate no longer sends the message (#490).
- iMessage images still being written are waited for instead of read as a small preview (#460).
- Web: one composer status line, resumed subagents keep their model badge, rendering fixes (#484, #501, #504).

### Security

- Private-memory guard bypasses closed: Unicode and case-folded path spellings, `..`-prefixed names, symlink-then-`..` paths, and private files sent as `STICKER:` (#464).

### Other

- Internal refactors with no behaviour change (#470, #471, #476, #477, #478, #479); test and docs cleanup (#469, #472, #473, #474, #475).

### Dependencies

- `@anthropic-ai/claude-agent-sdk` 0.3.319 → 0.3.325 (#458, #459, #461); additive type changes.
- `minimatch` 11.0.5 → 11.0.8 (GHSA-cf2h-pxjq-68xw). `zod` stays pinned at 4.4.3 (#359); `croner` stays on 10.x.
- Minor bumps: `eslint` 10.15.0; new web build deps (Tailwind, Radix, lucide); transitive refresh.

## 0.12.0 (2026-11-09)

### Features

- **Cron catch-up after downtime** (#450): **behaviour change, on by default.** A recurring run missed by more than its staleness window is skipped to its next slot instead of firing late, so a long outage no longer ends with every job firing at once. The default window is half the period (5 min to 12 h) for jobs that run daily or more often; weekly and longer jobs always catch up. Skips are reported to the owner in one DM. Set it per job with `tomo cron add/edit --stale-after <duration>` or `staleAfter` in `schedule_create`; `0` turns skipping off for that job.
- **Interrupted one-shots are retried** (#450): a one-shot reminder cut off by a restart is retried once on startup if it started within the last 2 hours. Otherwise it is parked and the owner gets a DM saying how to re-run it, including one-shots that older versions parked silently.
- **Web UI status in `tomo status`** (#449): shows whether the web UI is listening, or down with the failure count, last reason and next retry.

### Bug fixes

- The web UI supervisor no longer gives up after three failed starts; it retries forever with backoff capped at 5 minutes and logs an error when it starts backing off (#449).
- Chats, owner notices and tool results show only the short error message; full diagnostic detail stays in the logs (#452). iMessage send errors are logged with their real detail instead of `[object Object]` (#451).

### Security

- OAuth bearer tokens for external MCP servers are no longer passed on the `claude` command line, where any local process could read them with `ps`. They are passed in a private temp file that is removed once the CLI has read it (#448).

### Other

- Test wait ceiling raised for slow CI runners (#441); web UI docs updated for the new supervisor (#456).

### Dependencies

- `@anthropic-ai/claude-agent-sdk` 0.3.310 → 0.3.319 (#443, #446, #447, #455); additive and doc-only type changes.
- `zod` stays pinned at 4.4.3 (#359; GHSA-mrhx-c7xc-m3w5 remains).
- `minimatch` 10.2.6 → 11.0.5 (#454): the runtime copy is no longer affected by GHSA-g3hv-75wg-m249 (eslint's own nested copies, dev-only, still are). The only call site (the private-memory path guard) uses options 11.x still supports; the `**` matching changes can only make it deny more.
- Minor bumps: `vitest`/`@vitest/coverage-v8` 5.1.0, `eslint` 10.14.0 (#453), `commander` 15.1.0, `@clack/prompts` 1.9.0, `typescript-eslint` 8.72.2; transitive refresh.

## 0.11.1 (2026-10-26)

### Bug fixes

- Background subagents are no longer killed when the system prompt changes (e.g. after a workspace file edit). A stale session now waits for its background tasks to finish and report back before it is retired, for at most 2 hours, and never mid-turn (#436).
- Backups skip sockets, FIFOs and device nodes instead of aborting and leaving a `.tmp` directory behind (#438).

### Dependencies

- `@anthropic-ai/claude-agent-sdk` 0.3.303 → 0.3.310 (#434, #435, #439); additive and doc-comment type changes only.
- `zod` stays pinned at 4.4.3 (#359). `npm audit` reports GHSA-mrhx-c7xc-m3w5 (memory exhaustion on oversized constrained collections), fixed only in 4.6.6; it will be resolved when the pin can move.
- Minor bumps: `vite` 8.3.5 (#437), `typescript-eslint` 8.72.1; transitive refresh.

## 0.11.0 (2026-10-19)

**Upgrade notes: check before restarting.** `owner` replaces `identities`, and a channel with no `allowlist` is no longer open. Existing configs keep working, but:

- If your DMs were answered only because a channel had no allowlist, add your Telegram ID or iMessage handle in `tomo config` → Owner. The daemon warns at startup.
- Groups on a channel with no `allowlist` go silent until activated, including `passiveGroups` and earlier `/summon`s. To activate one, send the group secret in it (`tomo config` → Group chats) or add its id to the `allowlist`.
- DM entries in an allowlist (guest DMs) are no longer answered.
- With several identities, only `web.ownerIdentity` (or else the first) is answered. The others' cron jobs keep firing; `tomo config` → Owner → Convert legacy identities offers to disable them.

### Features

- **Single owner** (#426, #427): `owner: { name, displayName?, telegram, imessage }`. Every owner DM (Telegram, iMessage, web) goes to one `dm:<name>` session. An old `identities` config keeps its session, transcripts, cron jobs and model override. Replies go to the channel you last wrote from (`replyPolicy` is ignored).
- **5.5 models** (#427): **the default model changes** from `claude-sonnet-5[1m]` to `claude-opus-5-5[1m]`, which costs more. This applies only when `model` is unset; set `model: "sonnet"` to stay cheaper. Older ids are still accepted.
- **Simpler `tomo init`** (#427): pick Telegram, iMessage or both, and give a validated iMessage handle. `claude` no longer has to be on PATH, and `--force` merges onto the existing config.
- **Owner notices for hidden errors** (#420): errors kept out of a group chat, or out of silent crons and heartbeats, are sent to the owner's DM with a recovery hint, at most once per 30 minutes per chat and error type. **On by default**; turn off with `notifyOwnerOnSuppressedErrors: false`.

### Bug fixes

- A session whose stored conversation is gone (e.g. an archived group) resets and retries instead of failing every message (#424).
- `/login` works under launchd by using the Agent SDK's bundled Claude Code (#421); `/usage` refreshes an expired token instead of asking you to log in again (#419).
- MCP OAuth registers a client again when the issuer has rejected it, instead of ending on "Invalid client_id" (#417).
- `tomo config` and the daemon no longer overwrite each other's `config.json` edits (#426).

### Security

- DMs need an owner handle and groups need activation. Refused chats get no reply and no session, and iMessage doesn't load their attachments (#425).
- iMessage handles match exactly in E.164 form, so a number can't match the same digits in another country (#425).
- `/model` and `/restore` no longer fall open without an owner, the group secret is no longer logged (#425), and login links go only to the owner's DM (#426).

### Other

- Dependabot updates `react` and `react-dom` together (#431).

### Dependencies

- `@anthropic-ai/claude-agent-sdk` 0.3.296 → 0.3.303 (#422, #428); additive changes only.
- Minor bumps: `react`/`react-dom` 19.3.1, `vite`, `@playwright/test`, `eslint`, `typescript-eslint`, `vitest`; transitive refresh. `npm audit`: 0 vulnerabilities.

## 0.10.1 (2026-10-12)

### Bug fixes

- `/rewind` no longer refuses every count because of an old interrupted tool call. If the cut would split a tool call from its result, it moves back to the previous complete turn and tells you which message it rewound to (#407).
- `/rewind` works while a turn is stuck: it stops the running turn instead of waiting or failing with "Session history changed during rewind". Queued messages and scheduled jobs run afterwards on the rewound conversation (#408).
- `/rewind` can stop a stuck first turn in a new conversation, and shutdown no longer hangs on a rewind in progress (#408).
- Context rollups refuse an empty summary instead of replacing a period with a blank block, e.g. when `--summary "$(cat file)"` points at a missing file (#413).
- iMessage: editing a sent message works on macOS 26 and later (#414).

### Other

- Dependabot config: the `@types/node` and TypeScript 7 ignore rules were silently dropped by a duplicate YAML key; they are back (#405).
- Test isolation fix for vitest 5 (#415).

### Dependencies

- `@anthropic-ai/claude-agent-sdk` 0.3.289 → 0.3.296 (#409, #412); additive changes only.
- `ink` 7 → 8, `vitest` 4 → 5 (#415); unused `dotenv` removed.
- Minor bumps: `@playwright/test`, `typescript-eslint`, `vite` 8.3.3 (#415); transitive refresh. `npm audit`: 0 vulnerabilities.

## 0.10.0 (2026-10-05)

### Features

- **`/rewind [N]`** (#400): in the owner DM, fork the session back to before the last (or last N) messages. Useful after a refusal that keeps repeating.
- **Web chat for the owner DM** (#380): a browser UI on the same session as your messaging channels. **On by default** at `127.0.0.1:9465`, token-protected; turn off with `web.enabled: false`.
- **`agentProfiles`** (#352, #362, #363): per-subagent-type write roots and read/write deny paths, so a "read-only" reviewer can't modify the checkout.
- **Sandboxed shell for groups** (#355, #369): group sessions keep Bash, inside a kernel sandbox that can't reach private memory. `groupShellAllowlist` (#377) exempts trusted groups.
- **`lcm_rollup` tool** (#366): run a context rollup without a shell.

### Bug fixes

- Safeguard refusals are reported once, with a pointer to `/rewind` (#400).
- The first turn after a resume is no longer billed for the whole session's history (#389).
- iMessage: late-downloading attachments are delivered (#390); owner checks work when bound to a DM chat GUID (#394).
- Two contacts no longer share one transcript file (#357).
- Thinking-block summaries are no longer sent as replies; a dropped reply is asked for again. Reverses #297 from 0.9.0 (#364, #365, #367).
- Cron and session-registry writes are safe across processes (#356); cron schedules that can never fire are rejected (#349, #354).
- Rollup nudges no longer double-fire or get stuck; `schedule_enable` and the `pet_*` tools are callable (#349).
- Delivery failures are reported accurately (#348); fewer ways for one bad input to crash the daemon (#348, #350, #354).
- MCP OAuth refresh failures are logged and backed off (#350).
- Service and backup fixes: graceful shutdown no longer SIGKILLed by launchd, backups include an external sessions dir and skip `tmp/` (#350, #399).

### Security

- Private-memory guards are harder to bypass from the shell (#350, #355).
- `.claude/skills/` write exception uses real path containment (#350).
- Telegram checks the allowlist before downloading attachments (#353).
- The `tomo watch` error feed is redacted, so secrets like the bot-token URL no longer leak into it (#348).

### Other

- Contributor docs and templates (#361, #374); hook producers merge instead of overwriting (#351); test hygiene (#348, #366, #379).

### Dependencies

- `@anthropic-ai/claude-agent-sdk` 0.3.258 → 0.3.289. 0.3.280+ is required for `claude-opus-5-5`.
- `zod` pinned to 4.4.3: 4.5 breaks defaulted arguments on internal tools (#359).
- Minor bumps: `@clack/prompts`, `react`, `pino`, `pino-pretty`, dev tooling; transitive refresh. `npm audit`: 0 vulnerabilities.

## 0.9.0 (2026-09-02)

### Breaking changes

- **The BlueBubbles iMessage backend is removed** (#290). `imsg` replaced it on 2026-07-07; `src/channels/imessage.ts`, the `channels.imessage.url` / `password` / `webhookPort` settings and their `IMESSAGE_*` env overrides are gone. `channels.imessage.provider` survives as the on/off signal but now defaults to unset (it used to fall back to `"bluebubbles"`), so iMessage is off unless asked for; a config still pinned to `"bluebubbles"` raises one targeted startup issue naming the fix.

- **Outbound delivery is block-based, not token-streamed** (#292, #293). Each completed content block ships as soon as it closes, so text written before a long tool call reaches the user without waiting for the turn to end. Delivery is decided by block type rather than by pattern-matching prose, and `NO_REPLY` now suppresses only its own block — it cannot retract text already delivered earlier in the turn.

- **The legacy `[[NL]]` marker is no longer converted on any outlet** (#340). Newlines in a block are delivered as-is, and the system prompt no longer teaches the marker.

### Features

- **People records carry an optional `timezone`** (#343). Frontmatter takes an IANA region identifier (`timezone: Asia/Tokyo`); `upsert_person` writes it and `list_people` reports it. The prompt-cached roster gets the identifier only, while the per-message inbound stamp carries the live reading (`[imessage · Wed 09/02 20:50 PDT · sender 09/03 12:50 GMT+9]`), omitted when the sender has no zone or reads the same clock as the host. Fixed offsets, `Etc/*` and the all-caps aliases (`EST`, `UTC`, …) are refused because they carry no DST rules — ICU resolves `EST` to a zone that never observes daylight saving, which would read an hour wrong all summer. An invalid stored value renders as no time zone and is reported to the model as `timezone_invalid` so it can repair the record. Handling a message now reads the people registry once through a request-scoped snapshot instead of twice per group message.

- **Fabricated inbound markers in outgoing text are flagged instead of trusted** (#314). The model sometimes writes a line shaped like a fresh inbound message — `[imessage · …]`, `[group "Family"] kw: …`, `<tomo-event …>`, `System:` — inside its own reply and then answers it as if the owner had typed it. `src/agent/inbound-markers.ts` flags any such line that *starts* a line outside a code fence, so quoting or pasting these markers stays safe. Policy is **mark, don't truncate**: the block ships whole with one advisory line prepended to the wire copy only — the transcript, the error classifier and the silence policy all keep the model's verbatim words. Both model-authored outlets run it (reply blocks and `send_message` direct mode); each hit logs and increments `tomo_fabricated_markers_total{shape}`. The stamp and group-tag formatters moved into the same module, so detector and producer cannot drift.

- **`schedule_enable` MCP tool.** Enables or disables a scheduled task by id without deleting and re-creating it — the only way back for a job the daemon disabled after an interrupted run. Enabling clears the interrupted state, but only when that state is genuinely settled, so a toggle during a live resumed run cannot erase the evidence that the job was dispatched.

- **Inbound attachments of any MIME type are stored instead of dropped** (#289). A `.zip` sent over iMessage used to reach the agent as a bare object-replacement character — no text, no marker, nothing. Unsupported types are now copied to `memory/incoming-files/YYYY-MM-DD/…` and announced in a one-line notice with name, type, size and path. The path is deliberately all the model gets: the bytes are not attached to the message or uploaded to the API, and the agent opens the file with `Read`/`Bash` when it wants it. Sender-controlled filenames and MIME types are sanitised so neither can escape the directory or forge a marker, a file that never downloaded reports why instead of vanishing, and MIME-less rows are skipped only on a positive link-preview discriminator (of 1,287 rows in a live chat.db, 181 had no MIME type and 19 of those were real files).

- **`saveInboundFiles` config key and `TOMO_SAVE_INBOUND_FILES` override.** Gates the any-MIME store independently of `saveInboundImages`, defaulting to that key's value so an install that already opted out stays opted out. Turning it off still tells the agent a file arrived, just without a path.

- **A workspace path that cannot be rendered in an attachment notice is rejected at config load.** `TOMO_WORKSPACE` is free-form, and a path with a newline or `]` in it would split or truncate the single-line notice. Refusing at load beats neutralising the path, which would name a file that does not exist.

- **A rollup promotion that would replace an existing block says so** (#213). The daily nudge now reports `replacesExistingBlock` and tells the model the command overwrites rather than appends, and to carry the existing block's content into the fresh summary.

### Bug fixes

- **The daemon installs `unhandledRejection` / `uncaughtException` handlers at start** (#322). There were none, so one orphaned promise killed the process with none of `shutdown()`'s cleanup. An unhandled rejection is now logged and survived (rate-limited to 5 per minute, since each one fans out to every `tomo watch` client); an uncaught exception is logged and exits 1, after one synchronous salvage step that records unprocessed inbound so a received message never becomes a silent non-answer. A rejected `start` action takes the same fatal path instead of leaving a half-started daemon holding the pid file.

- **The daemon claims its PID file atomically as its first act, and `tomo stop` waits for the exit it reports** (#318). The file used to be written at the *end* of startup behind an `existsSync` check, so an autostart racing a manual `tomo start` left two daemons running. `acquirePidFile()` publishes it by `link()` under a lock directory, records the process start time so a recycled pid reads as stale rather than as a permanent refusal, and every reader shares one `isPidAlive`. `tomo stop` no longer prints success on the strength of having sent SIGTERM: it waits out a shared 60 s budget (10 s reported healthy mid-turn shutdowns as failures), and background `tomo start` waits until the pid file names its child before reporting started.

- **The legacy `[[NL]]` marker can no longer reach a channel** (#336). `send_message` direct mode and `edit_message` skipped the rewrite every reply block gets, so a cron morning brief reached iMessage with `AI[[NL]]· …` in it. Both outlets now run the same rewrite, and the transcript records what was actually sent.

- **A cron job interrupted by a restart is no longer silently fired a second time** (#313). `nextRunAt` only advanced on completion and the "already dispatched" guard was in-memory, so a daemon that went down mid-run came back and ran the job again — observed 2026-08-20, 39 seconds apart. Dispatch is now recorded durably before the turn starts (`markStarted` writes a run token that completion acknowledges), and `CronScheduler.start()` settles unacknowledged runs before its first due-scan: a recurring job fires once with a `[resumed]` note telling the model to check for side effects, a one-shot is disabled rather than fired again. Recovery is a precondition for scanning, a failed *write* after a successful turn is no longer recorded as a failed run, resumes are capped at three, and a run handed to a busy summoned session is only marked complete once it actually runs.

- **The cron store no longer loses writes or reads an unreadable file as empty.** Every save is a three-way merge against the file at write time under an optimistic `revision` re-checked immediately before the publishing rename, so a `tomo cron` process holding a stale snapshot cannot erase a dispatch record. A read or parse failure throws instead of returning `[]` (which let recovery report success with nothing to recover, then publish an empty store over the real jobs); the store still constructs, refuses to read or write until a later load succeeds, and every surface degrades in its own way — `tomo status` and `/metrics` render the rest of the report with the cron section marked unreadable rather than dying.

- **`tomo config` no longer writes `{}` over a config file it could not parse** (#315). `loadConfig()` returned `{}` for *any* failure, and every `configXxx()` is load → mutate → save, so editing the model on an unparseable config persisted `{"model":"…"}` and dropped the token, allowlist, identities and MCP servers — while printing success. Loading now distinguishes absent from unreadable, saving re-checks the file before the backup rotation so a `.bak` is only ever taken from a file that parsed, and the submenus that never read `config.json` stay usable.

- **A compact, prune or transcript rotation no longer deletes JSONL lines it could not parse** (#320). Three read-modify-**rewrite** call sites emitted only what parsed, so a mid-file tear from a power loss was made permanent by the next `tomo lcm daily`. `parseJsonl(text, { preserveUnparseable: true })` now carries each bad line verbatim in place and `serializeJsonlRecord` writes it back byte-for-byte; the opt-in widens the element type so the compiler forces every rewriting caller to narrow first, and read-only callers keep the old skip-and-continue behaviour. Carried lines never enter the conversation index or anchor a compaction range, each is logged once per file and line, and `--drop-unparseable` is the documented escape hatch.

- **A session registry that could not be read is no longer persisted as an empty one** (#317). A bare `catch` set the registry to `[]` for any failure, and the next `updateStats()` published `{version:1,sessions:[]}` — every conversation cold-started, the old JSONLs were orphaned and could never be TTL'd, with no log line at all. `loadRegistry()` now separates ENOENT from a read failure and keeps the last known-good state in memory. Mutators are classed by what refusing costs: bookkeeping (`updateStats`, `touchSession`, `setChatTitle`, `addParticipant`, `setReplyTarget`) skips silently, because it sits on the inbound and turn-completion paths where a throw drops a message or fails a good turn; link-changing (`setSdkSessionId`, `clearSdkSessionId`, `retireSdkSessionId`, `migrateSessionKey`) throws `SessionRegistryReadError`. Both guard before mutating, so nothing is left applied-but-unsaved.

- **A question asked during a silent turn is no longer answered into a void** (#301). Harness turns with `suppressDelivery` drop their reply text, so a user message steered into one was answered into the log. The steered message now carries a note saying its reply will not be delivered and to use `send_message` — targeted at the **audience the message came from**, not the session running the turn, so a summoned group's question is not answered privately to the owner. A mixed batch pairs each target with the message's ordinal rather than quoting sender text, which cannot be forged. Silent cron turns also carry the same "your reply text is not delivered" sentence continuity turns have, written inside the `<tomo-event>` envelope so LCM does not read it as conversation.

- **A queued group mention is no longer lost at shutdown** (#295, #338). The sweep of `queuedInbound` runs once, so a mention accepted after it was parked in a map nothing looks at again — acknowledged by the channel and gone. Such an item is now recorded instead of parked, on both the quiesce and the crash path, and queued inbound merges ahead of the batcher's items so the drained transcript reads in acceptance order.

- **iMessage threads photos, and a reply target is never lost to a send that didn't happen.** `ImsgChannel` sends threaded attachments through `send.attachment` with `reply_to`, and because threading is per message kind (stickers never thread), `Channel.send` can report `threaded: false` so the pipeline hands the target to the next message instead of considering it spent. Every fallback out of `ImsgChannel.send` reports it too, and a caption is offered the target its picture could not take — which is the whole turn when the block is a final `caption + MEDIA:path`.

- **A `thinking` block with text in it is delivered as a message when `showThinking` is off** (#297). Under `display: "omitted"` an empty thinking block is normal and still dropped; a non-empty one is the model having written its reply in the wrong block type. One session's transcript held 173 empty thinking blocks and 21 with text — all 21 were prose aimed at the owner, six of them answers he never got. Such a block is now rendered exactly like a `text` block, decided from block type and length alone.

- **A picture that fails to send no longer takes its caption with it.** `captionSent` was set on having *called* `send`, so a file that disappeared between the pipeline's `existsSync` and the channel's open lost the image, the text, and any `STICKER:` behind it. Both channels now raise a typed pre-flight `AttachmentUnreadableError`, the caption goes out as a normal text send, and the transcript records the caption verbatim followed by `[delivery failed] MEDIA:…`. The fallback is limited to failures that provably happened before dispatch — an ambiguous timeout may already have landed the picture, so re-sending the caption would be a duplicate.

- **One corrupt record no longer truncates a transcript recall** (#312 finding 37). `searchTranscript` ended its scan at the first record below the lower bound, and an unusable position coerced into a real one — a missing `seq` became `0`, a seconds-precision timestamp read as ancient — so one bad record abandoned the rest of the file and every archive behind it. A record whose position cannot be established is now skipped rather than used to end the scan.

- **A failed pet-state write no longer takes the daemon down** (#312 finding 15). `PetScheduler.tick()` ran `PetStore.save()` unguarded from both `start()` and its hourly interval, so `ENOSPC` or `EACCES` killed every channel and the `imsg rpc` child because a toy pet could not write its state file. The tick is wrapped and logged, and the interval is `unref`'d like every other background timer.

- **One bad `metrics` field no longer discards the whole block** (#312 finding 43). The whole object fell back on a single invalid field, and the defaults turn `activityLog` and `includeMessageText` back on — so a typo in `port` would have re-enabled writing transcript text into `activity.ndjson` for someone who deliberately turned it off. Each field is now validated on its own and raises its own named issue.

- **`splitText` no longer cuts astral characters in half.** Long messages were split by UTF-16 code unit, which could emit a lone surrogate; splitting is now grapheme-safe, including at pathologically small limits.

- **Every `sips` invocation is bounded by a deadline** (#312 finding 10). One hostile HEIC could wedge the inbound FIFO — and `quiesce()` — forever.

- **Transcript rotation is serialized and no longer erases concurrent appends** (#312 finding 5), a restore is staged and verified before it touches the live directories (#312 finding 4), an inbound image or document never overwrites an existing file (#312 finding 9), and `tomo backup`'s two unvalidated inputs are checked (#310) — `TOMO_BACKUP_RETENTION_DAYS=0` pruned every local backup.

- **Assorted daemon-lifetime fixes.** The rollup nudge cooldown persists across restarts (#311) and no longer re-nudges the same period as the tail advances; `VersionChecker` / `RollupRunner` cancel their initial-delay check in `stop()`; the post-update restart command is no longer built through a shell; session-initiated restarts are deferred (#278); Telegram's unsupported-document notice sanitises its sender-controlled fields; and the `showThinking` config reference points at `tomo restart` rather than a `/reset` command that does not exist.

### Security

- **Credentials no longer reach `tomo status`, the launchd error log, or `tomo.log`.** Three paths, one shared rule in the new `src/redact.ts`. `configIssues` stringified the whole channel entry it was complaining about — one bad `allowlist` printed the bot token into a file that goes into bug reports. The pino *message* carried live tool output: `summarizeToolResult` logs the first 500 characters of every tool result, so a single `Read ~/.tomo/config.json` wrote credentials into `tomo.log`, defeating the `0600` on the token store. And `logger.ts` had no `redact` config at all; it now scrubs by field name at any depth, through a wrapped `err` serializer, and by value shape for credentials that sit under no key at all. The scrubber is deliberately constrained so it cannot mangle prose — `token: null` and "access token expired." are pinned as tests, because a scrubber that damages logs is one that gets turned off — and the deep hook is written to be unable to take a log call down (no getter invocation, depth cap, revoked-proxy safe).

- **`tomo config` no longer prints the Telegram bot token to the terminal.** The bot-token prompt used `p.text` with the full token pre-filled; it is now `p.password` displaying `(set)`, with a blank answer keeping the existing value.

- **A blank environment variable no longer overrides the config file** (#312 finding 42). Seven overrides read `process.env.FOO ?? file.foo`, which only falls through on undefined — so `TELEGRAM_BOT_TOKEN=` blanked a configured token while the startup error pointed at the variable that *is* set, and `TOMO_WORKSPACE=` made whatever directory the daemon was launched from the workspace. All of them now go through `envVar()`, and `tomo start` names the ignored variables once, on a good boot and after a failed assertion alike. **Behaviour change:** `CLAUDE_MODEL=""` used to block startup and now boots on the configured or default model.

- **The cron MCP tools are bound to the calling session** (#319). The cron store is one flat file shared by every session, so a group chat could `schedule_list` and receive the full message text of every reminder the owner had scheduled privately, `schedule_remove` any id it was handed, or `schedule_create` into `dm:owner` with a crafted message. All four tools now share `canManageJob`: a session manages its own jobs, a `dm:` caller additionally manages group-keyed and session-less ones. `schedule_list` reports a bare count of what it cannot see (silence would have the model tell the user there are none), `schedule_create`'s `session` defaults to the caller and is validated, and ownership is re-checked inside each store write rather than against a snapshot. Audience is tracked **per turn** by `TurnAudienceRegistry`, not per session, because steering runs two turns concurrently on one key; overlapping turns that disagree fail closed.

- **A delegated turn carries the audience of the turn that asked for it** (#335). `send_message(mode: "delegate")` dispatches a turn onto the target session, and only `runUserTurn` registered an audience — so a group participant could delegate into `dm:owner` and have every cron tool in that turn run as the owner. The caller's audience is now resolved while the calling turn is still live and handed down; a caller whose own turn is unattributable is refused rather than run under a guess. The same hole from the other side — a group-keyed background turn handed to the summoning `dm:` session — is closed the same way.

- **Private people records and transcript recall are disabled while a group is summoned into a session** (#328). `/summon` routes a group's messages onto the owner's `dm:` session and `isGroupSessionKey("dm:owner")` is false, so `list_people` returned the `memory/private/people/` subtree and `recall_conversation` searched the owner's entire DM history on a phrase a group participant chose. Both families now resolve the turn's audience through `Agent.isOwnAudienceTurn`, with `includePrivate` and the new `canSearch` gate as per-call getters. Recall **refuses outright** for such a turn rather than searching the group's own transcript, which is stale for exactly that period. The prompt reminder states the norm ("the owner's private context is off limits for this turn") instead of naming disabled tools.

- **Files under `memory/private/` are unreadable while a group is summoned** (#334). The PreToolUse guard was only *installed* for group sessions, so on a summoned turn `Read memory/private/notes.md` simply went through. It is now installed for every session and its verdict resolved per tool call. Several containment gaps went with it: comparison is case-folded (APFS is case-insensitive and this is a deny predicate, so failing to establish containment meant allowed), Glob/Grep patterns are probed absolutely as well as relatively, a path landing in `private/` after symlink resolution is denied, and a `..` under `memory/` is refused outright rather than normalised. The Bash arm additionally refuses expanding globs, `find … -exec` and pipes into readers, recursive `grep`, any `rg`/`ag`/`ack`, and archive verbs — each reads a tree while naming no path the other rules can see.

### Dependencies

- Bump `@anthropic-ai/claude-agent-sdk` 0.3.232 → 0.3.258 (#285, #287, #298, #341, #342).
- Bump `grammy` 1.45.1 → 1.46.0, plus grouped dev-dependency updates (eslint, typescript-eslint).

## 0.8.14 (2026-08-14)

### Features

- **OAuth-authenticated MCP servers hot-mount into live sessions** (#275). When a background refresh, `/mcp login`, or pasted callback produces a fresh authenticated server config, Tomo now sends every live Agent SDK query that missed the server a replacement-safe full MCP map through `setMcpServers`, preserving already-mounted external servers and the per-session `tomo-internal` instance. Hot-mounts are serialized so simultaneous token completions cannot remove one another, and current-session bookkeeping follows the structured control result so `/mcp` reflects the new mount immediately. Existing session creation remains non-blocking; SDKs without runtime MCP management and rejected control requests log once and retain the next-session fallback.
- **External MCP health and headless OAuth completion** (#272). The owner-only `/mcp` command reports every configured external server's current-session mount state, OAuth expiry, pending flow, and latest auth failure; `/mcp login <server>` starts or reuses that server's background single-flight authorization without disturbing live sessions. OAuth redirects that land on another device's unreachable localhost can now be pasted verbatim into the owner's DM: Tomo routes by the unguessable `state`, completes the exchange with the server-held PKCE verifier, atomically persists the token, consumes the callback before it can enter model context, and confirms the server plus expiry. Callback states remain ten-minute, single-use credentials; groups never invoke paste-back handling, and a bare `code=` is accepted only when exactly one flow is pending.

### Bug fixes

- **Group session revival and summon exclusivity** (#270). A missing/expired external-MCP OAuth token could hold `LiveSession` creation behind the full ten-minute browser callback timeout, making an accepted group mention look silently stranded; OAuth authorization now continues single-flight in the background and the current session starts without that server, with a later session picking up the stored token. Queued group messages are revalidated asymmetrically at processing time so an active `/summon` takes ownership of pre-summon backlog, while `/dismiss` still cannot steal already-summoned work back; group cron/delegate work and attributed restart reasons follow the same exclusivity rule and queue on the summoned `dm:` session with its explicit group-reply reminder.

### Dependencies

- Bump `@anthropic-ai/claude-agent-sdk` 0.3.226 → 0.3.232.

## 0.8.13 (2026-08-07)

### Features

- **iMessage expressive-send effects and rich link previews** (#261). Effects are a property of a send, not a payload: `OutgoingMessage` gains a structured `effect` field surfaced through the `send_message` tool (direct mode only), never a text tag — channels that can't render effects ignore the field entirely, so no marker can leak into visible text on Telegram or the AppleScript fallback. `ImsgChannel.send` routes the first chunk through `send.rich` when a reply target and/or effect is present (continuation chunks stay plain: one effect per message, mirroring one thread reply per message); with the bridge down it falls back to a plain send plus a rate-limited re-probe. Effect names are validated in `ProactiveSendService` against the imsg `ExpressiveSendEffect` vocabulary — a typo'd name never fails the send, the text always delivers and the tool result names the rejected effect and the valid vocabulary (an error is only right when the caller can retry, and a fire-and-forget send can't retry without duplicating). A message part that is exactly one bare http(s) URL now sends as an Apple rich link preview via `send.rich`'s url mode, pre-gated on the bridge's `urlPreviewMessage`/`sendRichLinkAction` selectors. Rich-send fallbacks distinguish definite refusal from ambiguous failure: a JSON-RPC error *response* proves the child refused (nothing sent) and is safe to retry plainly, while a timeout or child death propagates instead — prefer a missing message over a duplicate. That also closes the pre-existing threaded-reply double-send window, which shares the branch.
- **iMessage native sticker sends** (#259). One `STICKER:` tag, discriminated by payload shape at the channel layer: a Telegram `file_id` keeps routing to Telegram's `sendSticker`; a local image path now routes to imsg's `send.sticker`, gated on `advanced_features` + the `send.sticker` RPC method + the `stickerSend` bridge selector. A sticker that can't send natively must not vanish — the sticker *is* the message, unlike an effect — so every definite non-native outcome (missing sticker surface, a `send.sticker` refusal over the 500KB/618px caps or an SMS chat) falls back to a plain image attachment; ambiguous failures (timeout, child death) propagate with no fallback. The degraded path calls `maybeReprobeCapabilities({ evenIfBridged: true })`, so a bridge that predates 0.13 heals when Messages relaunches. `attach_to` is deliberately left unwired — a single-valued tag can't name a target message, and overloading `replyTo` would silently turn "threaded reply" into the visually different "affixed to bubble" act. The workspace prompt documents both payload shapes and points at the curated collection in `~/.tomo/workspace/stickers/`.
- **`/usage` — Claude subscription limits in chat** (#255). Reports the current subscription's usage windows, driven off the `limits` array so per-model scoped caps are rendered rather than silently dropped: one line per limit grouped session-then-weekly, each with percent used, a countdown, and the local reset clock; the active limit is marked and elevated severity is flagged. Falls back to the legacy `five_hour`/`seven_day` windows when `limits` is absent. `src/agent/usage.ts` reads the OAuth token from the macOS Keychain (falling back to `~/.claude/.credentials.json` only when the `security` binary is absent — an operational Keychain failure surfaces an actionable message rather than a possibly-stale disk credential) and every failure mode resolves to a friendly one-liner; nothing throws. Auth-aware: API-key auth short-circuits without touching the Keychain, and gateway-routed models append a billing caveat. Owner + private-DM only, mirroring `/login`, so a group member can't trigger a Keychain read of the owner's plan. Requests carry a 10s `AbortSignal.timeout` tied to the response stream, and endpoint data is treated as untrusted throughout. Also a consistency pass: every slash-command response now leads with an emoji, with `⚠️` prefixing error/guard one-liners.
- **Native Claude Code plugin support via config** (#241). New top-level `plugins` array in `~/.tomo/config.json` — entries are local plugin paths or refs to plugins installed through the Claude Code CLI (`name` or `name@marketplace`), with an object form for `skipMcpDiscovery`. `src/agent/plugins.ts` resolves installed refs via `~/.claude/plugins/installed_plugins.json` (user scope preferred, unique bare-name matching), warns and skips instead of throwing, and flags component-less plugin dirs. Resolution happens at session spawn rather than config load, because installed paths are version-pinned and change on update; relative paths resolve against `~/.tomo` so the same config loads the same plugins regardless of where `tomo` was started.
- **Claude Opus 5 support** (#251). The `opus` / `opus-1m` aliases point at `claude-opus-5` / `claude-opus-5[1m]`, and it's surfaced in the `tomo init` model picker. Opus 4.8 remains usable as a direct model ID and keeps its display labels.

### Bug fixes

- **imsg capabilities are re-probed instead of frozen at startup** (#258, #260). `ImsgChannel` probed bridge capabilities exactly once in `start()`, so a boot-order race (daemon up before Messages.app relaunched with the bridge dylib — every macOS-update reboot or imsg upgrade) froze a degraded snapshot for the whole process lifetime, silently disabling typing indicators, read receipts, and threaded replies. Two mechanisms: a degraded first probe is retried quietly with backoff (≈2 min total) with the loud "run `imsg launch`" warning moved to *after* the schedule is exhausted, so a transient race resolves silently; and capability-gated sites kick a fire-and-forget re-probe when the cached answer is false, rate-limited to one probe per 30s and single-flight, so the gated call itself still skips exactly as before and the *next* call sees the fresh snapshot. The exhaustion warning distinguishes a probe that answered `advanced_features=false` (bridge not injected — run `imsg launch`) from one that kept throwing (capabilities unknown — check the imsg binary), since `imsg launch` would be the wrong remedy there. Nothing ever calls `imsg launch` automatically — it kills and relaunches Messages.app and stays a human decision.
- **Restart reasons route back to the initiating session** (#266). A `tomo restart --reason ...` run from one session's Bash tool delivered its reason to the blessed continuity session (first DM) on boot regardless of who initiated it — misrouting in both harmful directions: a DM-originated reason could leak private context into a group, and a group-originated one read to the DM session as its own pending work while the initiator silently lost its resume-context. Every live session's SDK child is now spawned with `TOMO_SESSION_KEY` (via `buildSdkEnv`), which the Bash tool inherits, so the restart CLI attributes its initiator with zero model cooperation; an explicit `--session <key>` flag overrides it. The reason file stays byte-identical plain text in both directions and attribution moves to a sidecar (`.restart-reason.session`) that only new binaries touch, so an old binary rolling back never delivers a JSON blob to the DM; the sidecar echoes the reason it was written for, so a stale one degrades to unattributed rather than attaching to a later reason. On boot: attributed → a continuity-style turn on the exact initiating session (groups included); attributed but unknown → dropped with a log line, never rerouted; unattributed (auto-update, human in a terminal, legacy file) → legacy blessed-session delivery, unchanged.
- **iMessage capability-gate refusals are legible** (#264). A closed gate was indistinguishable from a misreading gate. New `capabilityGateDiagnosis()` logs exactly what each gate read plus a verdict naming which link broke and its remedy — bridge down (`imsg launch`), CLI too old (upgrade imsg), selector *absent* (the running dylib predates the feature; quit Messages then `imsg launch`, since launch alone no-ops while the old resident bridge still answers ping), selector *false* (the OS removed the surface; nothing heals it). Wired at all three refusal points: sticker fallback, rich-link degrade (previously silent), and edit refusal. Signal provenance is documented on `ImsgCapabilities`: `rpc_methods` is a static list compiled into the CLI binary and proves nothing about the bridge inside Messages.app, while `imsg status` selectors are the live signal.
- **Sticker end-to-end fixes from the first real send/receive** (#265). A `send.sticker` refusal of the dylib's staging-hygiene family now logs a diagnosis naming the offending ancestor of the trusted staging root and the remedy — the RPC handler stages the file itself, so the refusal is never "we forgot to stage" but an ancestor failing the per-component walk (on the live machine, `~/Library/Messages` was `chmod 0777`). Inbound stickers are now described as stickers and resendable, mirroring Telegram's `describeSticker`, instead of being indistinguishable from photos. Inbound HEIC transcodes preserve transparency: stickers always convert to PNG and other HEICs probe `sips -g hasAlpha` and go PNG only when alpha is present — previously every HEIC was flattened to JPEG, which silently turned a transparent sticker background solid black.
- **Owner identity seeded at init so `/login` works from day one** (#247). `tomo init` collected the owner's Telegram user ID for the allowlist but never wrote an identities entry, so a fresh install had no configured owner and `/login` (and `/summon`) refused the only user of the bot with no hint how to fix it. Init now writes an owner identity binding that user ID, and `/login`'s refusal distinguishes the no-identities case and points at `tomo config` → Identities. The gate itself stays strict — `/login` mutates Claude credentials, so it never falls open the way `/model` and `/restore` do.

### Dependencies

- Bump `@anthropic-ai/claude-agent-sdk` 0.3.207 → 0.3.226 (#246, #253). Clears all 9 outstanding `npm audit` advisories, which were transitive through `@modelcontextprotocol/sdk` (`hono`, `ip-address`, `nanoid`, `postcss`).
- Bump `grammy` 1.44.0 → 1.45.1 (#244), `ink` 7.1.0 → 7.1.1 (#245), `react` 19.2.7 → 19.2.8 (#252), `minimatch` 10.2.5 → 10.2.6 (#256).
- Bump dev dependencies: `eslint` 10.7.0 → 10.8.1, `tsx` 4.23.0 → 4.23.11, `typescript-eslint` 8.63.0 → 8.66.0, `@types/react` 19.2.17 → 19.2.18 (#254).
- Bump `actions/setup-node` 6 → 7 (#242).
- Dependabot now ignores TypeScript 7.x (#248) — `typescript-eslint`'s peer range caps below it, so the grouped dev-dependencies PR failed `npm install` with `ERESOLVE` (#243). To be lifted and upgraded deliberately once upstream catches up.

## 0.8.12 (2026-07-12)

### Features

- **Prometheus metrics + activity log with Grafana stack** (#238). Two new `WatchBus` subscribers, gated by `config.metrics` (default off): a `prom-client` exporter on `127.0.0.1:9464` (turns, cost, per-session context, tool calls, cron, heartbeats, compactions) and an NDJSON activity log at `~/.tomo/logs/activity.ndjson` for Loki tailing (transcript text local-only, redactable via `metrics.includeMessageText=false`). `contrib/observability/` ships a docker-compose stack (Prometheus, Loki, Alloy, Grafana) with a provisioned Tomo dashboard.

### Dependencies

- Bump `@anthropic-ai/claude-agent-sdk` 0.3.201 → 0.3.207 (#237).
- Bump the dev-dependencies group (#236). The TypeScript ^6 → ^7 bump in that group was reverted — no `typescript-eslint` release yet supports TypeScript 7 (peer range caps at `<6.1.0`), so it broke `npm ci`.

## 0.8.11 (2026-07-09)

### Features

- **`imsg`-backed iMessage channel (BlueBubbles successor)** (#230, #231, #232, #234). A new `ImsgChannel` (`src/channels/imessage-imsg.ts`) implements the `Channel` surface over a single long-lived `imsg rpc` child (newline-delimited JSON-RPC 2.0 on stdio), selectable via `channels.imessage.provider: "imsg"` without touching the BlueBubbles channel. Inbound uses the `watch.subscribe` all-chat stream with attachments (local file paths), reply context, inbound tapbacks, slash commands, and group/DM mapping; outbound covers chunked sends, threaded replies via `send.rich` (with plain-send fallback), attachments, targeted tapbacks, typing indicators, mark-read, and unsend. Message edit is gated on the `imsg status --json` bridge selector probe, so on macOS 26 (where the edit selectors are gone OS-wide) the channel refuses cleanly instead of crashing Messages. The child restarts on crash with escalating backoff and resumes the watch from a persisted rowid cursor, and persistent GUID dedupe is shared with the BlueBubbles store so a provider cutover never re-dispatches messages. Session keys stay compatible — chat.db chat GUIDs are used verbatim (identical to what BlueBubbles reported), so existing session mappings survive. Inbound HEIC/HEIF attachments that `imsg` doesn't pre-convert are normalized to JPEG channel-side via macOS `sips` (by mime, `.heic`/`.heif` extension, or `ftyp` magic-byte sniff), read-only-safe (converts into a temp JPEG that is read then unlinked) and never dropped on conversion failure.
- **`tomo watch` — live mission-control TUI** (#229). An always-on terminal dashboard for watching what Tomo is doing, backed by a daemon-side event bus. `src/watch/bus.ts` is an in-process `WatchBus` singleton with a ring buffer, fed by emit hooks in `SessionStore.append` (inbound/outbound messages), `LiveSession` (tool start/end with durations, compact boundaries), `TurnRunner` (turn start/end with ingress source), the per-turn cost/context stats closure, `CronScheduler`, `ContinuityRunner`, and a pino tap (warn/error → "issue" events). `server.ts` serves NDJSON over `~/.tomo/watch.sock` (0600) — a snapshot on connect (vitals, cron next-runs, cost 24h/7d, feed backfill), then live relay; inbound "send" frames route chat into the dm session. The Ink/React TUI renders an activity feed (messages, tools with status + duration, turn summaries with cost + ctx%, cron, heartbeats), a pinned in-flight turn line, a vitals sidebar (context gauge, cost, next-up, last warn/error), a chat line, a raw-log-tail toggle, a group-traffic filter, scroll with follow mode, and a help overlay. Auto-reconnects with an offline header state and drops to a 15s idle render tick so it can stay open 24/7. The daemon never depends on clients.

### Bug fixes

- **Trailing `NO_REPLY` suppresses the whole block/turn** (#233). A reply whose final line(s) are a bare `NO_REPLY` is now suppressed entirely instead of delivering the stripped remainder — the agent narrates housekeeping turns and ends them with `NO_REPLY`, and that narration (sometimes including the literal `NO_REPLY` text) previously leaked to the channel (owner decision 2026-07-08: trailing `NO_REPLY` marks the whole response as not-for-the-channel). `agent/text-utils` gains `endsWithTrailingNoReply()` (`stripTrailingNoReply` stays exported for the watch TUI, which still shows the visible text); `TurnRunner.runSendTurn` (cron/continuity) silences the entire turn; imsg and BlueBubbles streaming drop a block whose trailing line is bare `NO_REPLY`; and Telegram streaming retracts the already-streamed message before the multi-part delivery path. Follow-up rounds close the Telegram over-4096 rollover gaps: finalized rollover head chunks are now deleted and un-recorded (new `forgetOwnMessage`) on every block-abandoning path (`finalFlush` suppression, multi-part re-delivery, `discardBlock`, `cancel`), suppression is judged on the full block buffer rather than the post-rollover slice, and attachment blocks (`MEDIA:`/`STICKER:`) are suppressed as a whole.
- **iMessage inbound reply context only for genuine threaded replies** (#234). Since the imsg cutover, nearly every inbound iMessage arrived tagged `[replying to: "..."]` even when the sender never used long-press → Reply, because the channel fell back to `reply_to_guid` — a chat.db column populated on almost every row (it points at the preceding message, usually our own last outbound; verified 186/186 inbound DM rows over 3 days carried it, vs. 7 with a genuine thread originator). The reply marker is now gated on `thread_originator_guid` only, with fallback to the recent-message ring and then a quote-less marker. Outbound threading and tapback handling are untouched.
- **imsg channel post-merge review fixes** (#232). `stop()` no longer leaves in-flight requests hanging forever — `killChild()` now rejects pending requests before nulling the child. A failed row with no numeric rowid (parsed as `0`) no longer wedges the cursor floor permanently — it is logged and skipped. A write parked on `drain` now settles when its response arrives (the response proves the child consumed the line), so a healthy answering child is never killed by the drain backstop. A temp JPEG from a failed HEIC conversion is unlinked instead of leaking.

## 0.8.10 (2026-07-06)

### Features

- **Edit and unsend Tomo's own sent messages** (#226). New `edit_message` and `unsend_message` MCP tools let the agent fix or retract a message it already delivered — the most recent own message by default, or a specific one via case-insensitive substring match over its own recent messages (matching `fromMe` messages only). `Channel` gains optional `editMessage`/`unsendMessage` capabilities: Telegram uses `editMessageText` (with a Markdown→plain fallback mirroring `send()`) and `deleteMessage`, with friendly errors for Telegram's ~48h delete window; iMessage/BlueBubbles uses the Private API `/message/:guid/edit` and `/unsend` (macOS Ventura+; Apple's 15-min edit and 2-min unsend windows), updating or dropping the cached ring text on success. Telegram now also tracks a per-chat recent-message window, so `react_to_message`'s `match` and `send_message`'s `reply_to` are no longer iMessage-only. Captioned Telegram photos are now recorded into that window too (via `editMessageCaption` fallback), so a no-match `unsend` right after one no longer deletes the previous text message instead of the photo.
- **iMessage reply threading and targeted tapbacks** (#221). Inbound threaded replies (`threadOriginatorGuid`) surface as a `[replying to: "..."]` marker quoting the first 60 chars of the original, degrading to a quote-less marker when the lookup fails and never blocking delivery. Outbound honors `OutgoingMessage.replyTo` on the Private API (`selectedMessageGuid` + `partIndex`, first chunk only). A bounded per-chat window (50) of recent message GUIDs + text is tracked from the webhook for both inbound and `isFromMe` rows and exposed via the new optional `Channel.recentMessages`.
- **`/pause` and `/resume` for group chats** (#224). Any group member can `/pause` to temporarily silence Tomo in that group — inbound group messages are dropped at receipt, never reaching a session, the batcher, or the transcript, so nothing from the paused period enters context. `/resume` lifts it. Both are group-only and need no owner identity. The new `PauseStore` persists paused keys at `~/.tomo/data/pauses.json` (surviving restarts); `enqueueMessage` gates before routing resolution (so a paused group can't extend a summon's activity clock) and re-checks per item at batch-processing time. Registered in Telegram (command list + bot menu) and iMessage, and surfaced in `/status`.
- **`tomo status` dashboard and config health** (#225). `tomo status` is upgraded from a bare PID/uptime line into a dashboard: daemon state, config validation issues, configured channels, active sessions (context %, queries, cost), and upcoming scheduled-task runs. `tomo config` now shows daemon state at the top and surfaces `configIssues` inline — previously a broken config value silently blocked startup with no hint in the very UI meant to repair it. Pid-file liveness helpers are extracted into `src/cli/status-info.ts`, shared by the daemon, status command, and config menu.
- **Scheduled-tasks view and cron enable/disable** (#225). The interactive `tomo config` menu gains a "Scheduled tasks" section showing each cron job's status (enabled/disabled, schedule, next/last run, failure state) with enable, disable, and remove actions. New `CronStore.setEnabled()` keeps a disabled job but stops it running; enabling recomputes the next run and re-arms an expired one-shot with its retry budget reset. Same actions exposed via `tomo cron enable/disable <id>`. Shared schedule/relative-time formatters moved to `src/cron/format.ts` so the CLI and config view render consistently (`every 2h` instead of `every 120m`; relative next-run times).

### Bug fixes

- **Send-turn responses ending in `NO_REPLY` no longer drop earlier text** (#223). Non-streaming turns (cron jobs, delegate `send_message` notifications, continuity heartbeats) run through `TurnRunner.runSendTurn`, which sees the whole turn's text blocks joined into one string. A blanket `includes("NO_REPLY")` check silently dropped the entire response when a turn emitted real user-facing text mid-turn and only ended with `NO_REPLY` (e.g. text → tool_use → `NO_REPLY`). New `stripTrailingNoReply()` peels only a bare trailing `NO_REPLY` block, so earlier substantive text still ships while a response whose only content is `NO_REPLY` stays silent and housekeeping turns are unaffected.
- **Slash commands gated on the channel allowlist; `/restore` and `/model` owner-gated** (#220). Slash commands went straight from `Channel.onCommand` into the handler without the allowlist check that inbound messages get; `handle()` now checks `router.isAllowed()` first and drops disallowed chats silently. `/restore` and `/model` additionally require the sender to own a configured identity (unchanged when no identities are configured). `persistModelOverride`'s config read/parse/write is hardened so a malformed `config.json` yields an error reply instead of an unhandled exception, updating in-memory state only after a successful write.
- **iMessage command dispatch normalizes the sender address** (#220). The BlueBubbles webhook's slash-command path passed the raw handle address as `senderId` while the message path normalized it, so a formatted address like `+1 (555) 123-4567` failed owner checks against a configured `+15551234567`. Command dispatch now derives `senderId` exactly like the message path.
- **`tomo status` uptime and disabled-cron next-run** (#225). `getDaemonStatus` could report a slightly negative uptime when the pid file's mtime landed a fraction ahead of `Date.now()` (filesystem timestamp granularity) — now clamped to zero. Disabling a cron job left its `nextRunAt` in place, so views showed a "next run" for a job that would never fire — now cleared on disable.

## 0.8.9 (2026-07-05)

### Features

- **People registry for group-chat identity recognition** (#214). Group senders used to be just a display-name string, so a friend using a nickname, renaming their Telegram profile, or appearing under a different name per channel looked like a different person — and recognition relied on the model remembering to consult a freeform memory file. Identity resolution is now deterministic and harness-side, keyed on stable channel ids, with a structured people registry as the source of truth: `IncomingMessage` carries a `senderId` (Telegram user id, normalized iMessage address); `SessionEntry.participantIds` tracks display names seen per id so profile renames stay one human; person records live at `memory/people/*.md` (DM-only ones under `memory/private/people/`) with name/aliases/handles frontmatter and automatic handle binding the first time a sender's name unambiguously matches an unbound record. Group transcript lines annotate the canonical identity inline (`kw 🚀 (Kevin Wang): ...`), the group prompt lists resolved participants, and every prompt gets a PEOPLE roster. New `list_people` / `upsert_person` MCP tools let the agent maintain the registry. Private records never enter group flows: the transcript annotation and auto-bind candidates are unconditionally public-scoped (so a group-only DM record can't leak or double-bind), and display-name matching falls back to comparing with emoji/symbols/punctuation stripped so a decorated profile name (`kw 🚀`) still binds against alias `kw`.
- **Prune-first context nudge** (#211). The compaction ladder now attempts a cheaper tool-result prune before escalating to a daily rollup nudge. The post-turn context-pressure check is skipped on the turn that actually compacted, whose in-memory reading is measured against the pre-rewrite context and always reads stale-high — that stale reading used to escalate every prune straight into a daily rollup, defeating prune-first; the next turn's fresh reading on the reloaded session now drives both escalation and latch reset.
- **Satellite iMessage tagging** (18d0e37). Inbound iMessage text from an iMessageLite / satellite source (detected from the BlueBubbles message or handle service) is prefixed with a short satellite marker, with dispatch-level coverage for serialized handle service and empty satellite rows.

### Bug fixes

- **Proactive and system-turn deliveries are now recorded and correctly routed** (#204, #205, #206). A batch of `#203` fixes closing the "delivered but unrecallable / misrouted" gaps for messages the assistant sends outside a user turn. Continuity heartbeats, cron-window deliveries made during heartbeat turns, and the post-restart status notice were never written to the transcript (the continuity `TurnSpec` used `transcript: "never"`, now `"on-delivery"`; the opt-out policy was removed so no turn type can skip recording again). `send_message` calls targeting a raw `<channel>:<chatId>` key that matches an identity's bound DM chat now canonicalize to that identity's `dm:` session for transcript/recall purposes while delivery stays pinned to the named channel, and `delegateToSession` threads the raw reply-target through as a delivery override so a pinned `telegram:<chatId>` delegate no longer gets re-routed to a different channel by the dm session's reply policy. `normalizeSendTarget` now matches iMessage chats by the identifier extracted from the chat GUID (shared with the router via `extractImessageIdentifier` in `sessions/keys.ts`), with group keys excluded.
- **LCM compaction range safety anchors** (#209). Compaction ranges are now guarded with UUID anchors so a range resolved against one view of the session file can't silently compact the wrong events if the file shifted underneath it.
- **LCM nudge: empty daily nudges and CJK token estimates** (#207). Empty daily nudges are handled instead of firing a no-op housekeeping turn, and the token estimate accounts for CJK text; a redundant nudge session lookup was also removed.
- **LCM cleanup: dead code, TOCTOU trigger race, and timezone parsing** (#206). Removed a duplicated `removeSet` loop in `compact.ts` whose comment described behavior that didn't exist, plus unused `countRawTailToday`/`convIndices` helpers; `checkAndClearCompactTrigger` now unlinks directly and treats `ENOENT` as "no trigger" so a concurrent clear can't throw out of post-turn bookkeeping; and `resolveTimeRange` parses date-only boundaries (`YYYY-MM-DD`) as the full local day instead of UTC midnight, so `--to-time 2026-03-28` now includes that whole day.

### Other

- **Unified `<tomo-event>` envelope for harness-composed messages** (#212). The two ad-hoc conventions for harness-injected user-turn messages (bare `System: ...` prefix and bracketed `[System: ...]` note) are replaced with a single XML envelope built by one helper, migrating all 13 producers (heartbeat, restart, cron, lcm-rollup, context-nudges, summon/dismiss, audience, errors, direct-send, delegate) with body content unchanged; consumers stay tolerant of the legacy forms so old transcripts never need migration. The envelope escapes any body-injected `</tomo-event>` closer with a minimal injective scheme so user-controlled cron/direct-send/delegate text round-trips exactly and can't close the envelope early. Also adds a conservative outbound scaffold-leak filter that truncates assistant messages at an anchored `end_of_dialog` sentinel or a paragraph-initial narrator leak before delivery.
- **LCM rollup quality feedback** (#210). Improved the quality signal surfaced by the daily-rollup path so low-value rollups are easier to spot.
- Bump `@anthropic-ai/claude-agent-sdk` from 0.3.195 to 0.3.201 (#217).
- Bump `@clack/prompts` from 1.6.0 to 1.7.0 (#216).
- Bump dev dependencies: `tsx` 4.22.4 → 4.23.0 and `typescript-eslint` 8.62.0 → 8.62.1 (#215).

## 0.8.8 (2026-07-03)

### Features

- **Conversation recall** (#200). New tomo-internal `recall_conversation` MCP tool gives the agent case-insensitive substring search over its own transcript — including messages compacted out of the SDK context window or moved into monthly rotation archives — with optional ISO 8601 time bounds and a paging hint when results hit the limit. Search is scoped to the calling session's key, so a group session can only recall that group's history (never DMs); results are oldest-first with timestamps, roles, sender names, and seq numbers, and per-message excerpts are capped at 400 chars. The harness prompt now tells the agent to search history before claiming it doesn't remember. `SessionStore.searchTranscript` also skips records without string content instead of aborting the whole search.

### Bug fixes

- **Lazy retirement of prompt-stale sessions** (#201). A system-prompt hash change used to retire every live session at once — idle sessions closed and busy ones yanked from the map, so the next message for a busy key spawned a parallel fresh session (losing the steering target) while every key paid an MCP reconnect and full prompt-cache rewrite simultaneously; frequent workspace memory-file writes made this a recurring mass-churn event. A hash change now only *marks* sessions prompt-stale: a stale session keeps serving its in-flight (and queued/steered) work and retires at its next idle boundary, so conversations are never interrupted and reconnects stagger with each key's natural traffic. The hash is checked on every `getOrCreateLiveSession` call, so even a lone long-lived session notices workspace changes by its next idle turn.
- **1h prompt-cache TTL under api-key/gateway auth** (#201). Sets `ENABLE_PROMPT_CACHING_1H=1` in the SDK child env unless the user already sets it. Without the flag, api-key and LiteLLM-gateway sessions silently fell back to the 5-minute cache TTL and re-paid full cache writes on their large system-prompt prefixes; it is a no-op on subscription auth.
- **Telegram polling backoff and cron one-shot retries** (#199). Telegram polling restarts now back off exponentially (3s doubling to a 5-minute cap) instead of hot-looping every 3s on a permanent failure like a revoked token; a run that stays up past 60s counts as healthy and re-arms the backoff, and the pending restart timer is cleared on `stop()`. Failed one-shot (`at`) cron jobs now get two delayed retries (5 minutes apart) before being disabled instead of being silently disabled on the first error — the reminder is the deliverable. Recurring jobs are unchanged.
- **Codebase-review bug fixes** (#198). Group activation via secret no longer creates an allowlist on an open channel (which locked out every other chat, including the owner's DM), and a newly created in-memory allowlist is seeded with identity-bound chatIds. The continuity heartbeat fallback resolves private targets only, so a heartbeat can never run on a group session and leak its prompt there. `LiveSessionManager`'s reset-and-retry matches session-lifecycle errors narrowly instead of any error mentioning "session", preventing full-turn re-runs (and duplicated side effects) on unrelated failures. Telegram mention detection uses word-boundary matching so `@mybot` no longer matches inside `@mybot_backup`. Telegram photo sends with captions over the 1024-char limit ship the photo captionless and deliver the text as its own chunked message instead of failing the whole send.

## 0.8.7 (2026-07-01)

### Features

- **Sonnet 5 default and flexible model IDs** (#186). `sonnet` now resolves to `claude-sonnet-5`, the fallback/default model and `sonnet-1m` resolve to `claude-sonnet-5[1m]`, and `/model` accepts future direct model IDs without requiring a code update while keeping LiteLLM `provider/model` names behind the gateway guard.
- **Chat cost command** (#186). `/cost` reports the current session's 1d, 7d, and 1mo cost totals from daemon usage logs.
- **Transcript tail-loading, monthly rotation, and recent-first search** (#190). Session transcripts are no longer loaded whole into memory and kept forever — `get()` reads only the last N messages (backwards, in chunks) and the in-memory cache trims back to the tail as it grows. Active transcripts over 2MB rotate prior-month messages into monthly archive files with a crash-safe, seq-based idempotence guard, and sequence numbers continue from the archives even when rotation empties the active file. `searchTranscript()` now streams newest-first with early exit and returns the most *recent* matches when the limit truncates (it previously returned the oldest), continuing into archives as needed. `/status` turn counts and session `createdAt` survive rotation.
- **Config validation with zod** (#196). The hand-rolled config coercion was replaced with zod schemas. Invalid values still fall back to their defaults so `tomo init`/`tomo config` can repair a broken file, but every fallback is now reported with the field, offending value, and default used — and `tomo start` refuses to launch the daemon with the aggregated list instead of running on silently-wrong settings. Malformed `config.json`, invalid identity entries, and boolean-like strings (`"true"`/`"1"`/`"yes"`) are all handled consistently; an omitted `lcm.nudgeResetPct` is derived from `nudgeAtPct` as before.

### Bug fixes

- **Session cost totals survive restarts** (#188). `totalCostUsd` was assigned the SDK's cumulative per-process cost instead of accumulating the per-turn delta, so it silently reset to the current process's spend on every daemon restart or session reload.
- **Single compact-nudge path with hysteresis** (#189). Two overlapping nudge paths both evaluated the same turn's context stats — at ≥80% usage both fired, queueing two token-costing housekeeping turns back-to-back. There is now one nudge check per completed turn with two escalation levels (daily rollup at `nudgeAtPct`, compact skill at 80%) behind a shared hysteresis latch that re-arms below `nudgeResetPct`. The check also now covers the session-error retry path and unowned SDK background turns, which previously skipped post-turn bookkeeping entirely.
- **Cron scheduler correctness** (#187). A per-job in-flight guard replaces the whole-tick lock, so one long-running job no longer delays every other due job; due jobs dispatch concurrently and `every` schedules advance from the scheduled due time instead of run completion (no more cadence drift, no burst-firing after downtime). Cron run status now reflects reality — turns that complete with agent-level errors are recorded as `error` instead of always `ok`.
- **Performance and robustness fixes from a codebase review** (#187). The session registry is no longer re-read and re-parsed from disk on nearly every store operation (~16x faster via an mtime+size check), and a system-prompt change no longer closes busy sessions mid-turn — they retire from the map immediately but close only once idle, instead of tripping a reset-and-retry that repeated the turn's side effects. Prompt-retired busy sessions are also now closed on daemon shutdown.
- **Cleanup batch: small correctness fixes** (#191). Prompt-change detection hashes with SHA-256 instead of a collision-prone 32-bit rolling hash; Telegram mention-stripping escapes the bot username before building a RegExp and download-failure logs redact the bot token; numeric env vars fall back to defaults on garbage input instead of propagating `NaN`; `CronStore.add()` reloads from disk before mutating so a stale in-memory snapshot can't resurrect jobs removed by another process.

### Other

- Internal refactor: the monolithic `Agent` class was split into focused subsystems — inbound queues and delivery primitives (#192), a spec-driven `TurnRunner` unifying the user/cron/continuity turn pipelines (#193), and `LiveSessionManager` + `ProactiveSendService` owning session lifecycle and proactive sends (#194).
- Split the 3,634-line agent integration test suite into nine feature-scoped suites with a shared harness (#195).

## 0.8.6 (2026-06-30)

### Features

- **Newline message-splitting** (#179). A line break in the assistant's reply is now delivered as a *separate* chat message, mimicking natural texting rhythm instead of one block with linebreaks. Blank lines act as separators (never producing empty messages) and each piece is trimmed. The literal token `[[NL]]` is an escape hatch — it is restored to a real newline and does **not** split there, so code snippets and lists that must stay together can live in one message. Caption text before a `MEDIA:` tag still rides with the media as one captioned message. Wired through both iMessage (buffer-on-finish) and Telegram (streaming edit-in-place), documented in the default `AGENT.md` and the system skill, and extended to the direct/system delivery paths (#182).
- **Deliver SDK background task replies** (#178). Unowned SDK turns — output produced by the SDK with no waiting request, such as background task replies — are now routed to a default delivery target instead of being silently dropped.

### Bug fixes

- **Activity-based live-session timeout** (#181). The session timeout now refreshes on SDK activity rather than firing on a fixed per-turn deadline, so long-but-legitimate turns are no longer killed prematurely.
- **Literal newline token splitting** (#183). Fixes `[[NL]]` token handling in the outbound message splitter.

### Other

- **More readable `tomo logs`** (#184). `tomo logs -f` now renders sender, group title, outbound session key, and subagent name inline instead of burying them in raw JSON. Subagent tool calls are attributed to the spawning agent (`agent=<subagent_type>`, including nested spawns), and tool-result errors get an `[ERR]` prefix.
- Remove dead `AGENT`/`SOUL`/`IDENTITY` templates under `src/workspace` (#180).

## 0.8.5 (2026-06-26)

### Features

- **API key authentication config** (#158). Adds explicit API-key auth configuration and prevents the Anthropic API key from leaking to custom gateways/base URLs.
- **Claude login from the owner DM** (#165). The owner can authenticate Claude directly through a DM command instead of the CLI only, with clearer messaging when login verification fails.
- **Custom workspace for SDK sessions** (#175). SDK sessions now honor a configured custom workspace path. Runtime path resolution was consolidated into a new `runtime-paths` module.

### Bug fixes

- **iMessage inbound webhook dedupe is now persisted** (#163). Webhook dedupe state survives daemon restarts instead of living only in memory, so restarts no longer risk re-processing recently seen messages.
- **Direct-send note attribution** (#148). Summoned-group direct sends are attributed to the correct caller, attribution is caller-aware, and pending notes are capped.
- **Suppress group LCM output** (#164). Lifecycle-management chatter no longer leaks into group chats.

### Other

- Test against Node 26 in CI and align Node typings (#171).
- Extract `backup-workspace` out of the backup command.
- Bump `@anthropic-ai/claude-agent-sdk` `0.3.181` → `0.3.195` (#173, #169, #176).
- Bump `grammy` `1.44.0` (#168), `@clack/prompts` `1.6.0` (#170), `eslint` `10.6.0`, `actions/checkout` v7 (#166), and the dev-dependencies group (#174).

## 0.8.4 (2026-06-19)

### Features

- **`/summon` — pull your main session into a group chat.** A configured identity's owner can `/summon` in an allowlisted group so the group's messages run on their unified `dm:` session (full personal context) until `/dismiss` or after `summonExpiryMinutes` of group inactivity (default 60; `0` disables, `TOMO_SUMMON_EXPIRY_MINUTES` to override). Turn output stays in the owner's private DM — group-facing replies require an explicit `send_message` direct-mode call — so private context never auto-posts to the group. Summon state is persisted across daemon restarts, lapses lazily, and an audience-switch note is injected when a `dm:` session's inbound audience flips between private DM and a summoned group.
- **Configurable continuity heartbeat.** The continuity heartbeat interval is no longer hardcoded and can be tuned via config.
- **`pet_status` chat command** (#157). Surface the virtual pet's current state directly from chat.
- **Message steering on by default** (#150). `steering` now defaults to on (`TOMO_STEERING=false` to opt out), and direct sends were cleaned up alongside it.

### Bug fixes

- **`/summon` no longer emits a spurious "expired — handed back" notice on re-summon** (#160). The "already summoned?" guard read (also used by `/status` and `/dismiss`) lazily expired a lapsed summon and fired the group-facing handback notice, so re-summoning a group whose previous summon had gone stale posted a contradictory pair of messages. The handback notice now fires only on the real group-message routing path; guard reads still clear the `dm:` session's stale "summoned" context, but silently.
- **Session timeout recovery and LCM typing fixes** (#155).
- **iMessage typing-indicator lifecycle fix** (#154). The typing indicator is started and cleared correctly across the message lifecycle.
- **`send_message` MEDIA/STICKER tag parsing in direct mode** (#147). Attachment tags are now parsed in direct sends, with regression coverage.
- **Virtual pet hunger pacing tuned** (#149).

### Other

- Internal refactor: extracted inbound batching and chat-command handling out of the `Agent` class (#145).
- Bump `@anthropic-ai/claude-agent-sdk` `0.3.168` → `0.3.177` → `0.3.181` (#159, #153).
- Bump dev-dependencies group (#152).

## 0.8.3 (2026-06-11)

### Features

- **Message steering** (#142). New optional `steering` config (`TOMO_STEERING=false` to opt out, default on) lets user messages that arrive during an in-flight tool-using turn bypass the per-session queue and inject at the next tool-call boundary. If the current turn has no boundary left, the message runs as the next follow-up turn. Cron, continuity, and other system-originated turns continue to queue normally.

### Bug fixes

- **Six high-severity fixes from a codebase review** (#140):
  - Fresh installs no longer crash on every CLI command (including `tomo init` and `--help`) when no channel is configured — channel validation moved from config load to daemon startup, and `tomo start` now validates before spawning the background child instead of printing "started" while the daemon silently dies.
  - The iMessage webhook server binds `127.0.0.1` instead of all interfaces and caps request bodies at 1 MB; the webhook is also registered as the literal `127.0.0.1` (BlueBubbles could resolve `localhost` to `::1` and get connection refused), with stale `localhost`-form registrations from earlier versions cleaned up on upgrade.
  - The cron scheduler no longer re-fires a due job on every 30s poll while a long agent run is still in flight (re-entrancy guard on `tick()`), and tick errors are caught instead of becoming unhandled rejections.
  - Telegram streaming no longer silently drops content when a send/edit fails: progress is only advanced on success, the final flush retries with backoff, blocks over 4096 chars roll over into a new message, and `send()` chunks long text like iMessage does.
  - `tomo backup restore` no longer deletes the preserved `.claude` directory along with the workspace tree; the backup's custom skills are merged in without overwriting live ones.
  - The LCM compact nudge goes through the per-session queue instead of a fire-and-forget run that could overlap the next user message.
- **Multi-process race and atomic-write fixes** (#141). The daemon and CLI commands (`tomo cron add`, `tomo sessions clear`, `tomo config`, `tomo lcm prune-tools`) mutate the same files and could clobber each other:
  - `SessionStore` registry mutators and list APIs reload from disk before acting, so CLI-side changes are no longer reverted by the daemon's next stale save.
  - `CronStore.markRun`/`remove` reload before saving, so a job added while the daemon executes another job is no longer silently deleted.
  - The MCP OAuth token store, pet store, and SDK session repair now write atomically (temp + rename) — a crash mid-write previously left truncated JSON that could permanently discard every MCP server's refresh token.
  - `tomo lcm prune-tools` rewrites the live SDK JSONL with the same concurrent-append-safe machinery as compaction, instead of a plain read/write that could truncate events the SDK was appending mid-prune.

### Other

- Raise minimum Node version to 22.12 (#139).
- Internal cleanup: extracted shared `fs-utils`, `jsonl`, and session-key helpers (#138).
- Bump `commander` 14.0.3 → 15.0.0 (#123).

## 0.8.2 (2026-06-08)

### Features

- **Continuity script hook.** `~/.tomo/config.json` can now include an optional `continuityScript` path or object. On each scheduled heartbeat or manual `tomo continuity` trigger, Tomo runs the script once, captures bounded stdout/stderr or failure status, and appends that result to the normal continuity prompt before sending it to the agent.
- **LCM global fresh tail (cross-day warm context)** (#131). New `config.lcm.globalFreshTail` (default `false` — today-only behavior unchanged when unset) makes the LCM fresh tail a session-global boundary instead of a per-day one. With it on, the newest N conversational turns stay warm across day boundaries, so a new day starts with warm raw context instead of cold-starting from summaries. Implemented without a `compactSession` API change: daily rollups simply stop their range before the warm suffix, and `findDuePromotions` defers promotion of raw inside the window (serving as both the no-re-nudge guard and the GC trigger). A new `isWarmTailCandidate` classifier counts real user/assistant turns while ignoring cron/heartbeat injections and tool machinery; retention is positional so interleaved events and the `parentUuid` chain are preserved.

## 0.8.1 (2026-06-07)

### Bug fixes

- **Coalesce split iMessage fragments into one turn** (#130). iMessage/BlueBubbles often delivers a single user message as several rapid-fire webhooks (text, then a link preview, then an attachment), which Tomo processed as separate turns. Inbound iMessage bursts now wait a short settle window so the fragments coalesce into a single user turn before the agent runs. The window is configurable via `imessage.inboundSettleMs` / `IMESSAGE_INBOUND_SETTLE_MS` (default 1500ms) with a per-burst ceiling via `imessage.inboundMaxSettleMs` / `IMESSAGE_INBOUND_MAX_SETTLE_MS` (default 5000ms) so a continuously extended burst can't be delayed indefinitely.

### Other

- Bump `@anthropic-ai/claude-agent-sdk` 0.3.161 → 0.3.168 (#133).
- Bump `@clack/prompts` 1.5.0 → 1.5.1 (#134).
- Bump dev-dependencies group (#132): `@types/node` 25.9.1 → 25.9.2, `@vitest/coverage-v8` & `vitest` 4.1.7 → 4.1.8, `tsx` 4.22.3 → 4.22.4, `typescript-eslint` 8.60.0 → 8.60.1.

## 0.8.0 (2026-06-03)

### Features

- **LiteLLM gateway / ChatGPT subscription support (experimental)** (#126). Tomo still runs on the Claude Agent SDK, but `~/.tomo/config.json` can now include a `litellm` gateway block that points the SDK child process at a LiteLLM proxy via `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` (also overridable with `TOMO_LITELLM_BASE_URL` / `_API_KEY` / `_MODE`), keeping sessions, memory, workspace, MCP tools, and LCM behavior intact while routing model calls through the proxy. The config UI offers a first-class `chatgpt-subscription` mode (including the tested `chatgpt/gpt-5.5` path and proxy setup notes) alongside generic Anthropic-compatible proxies; `/model` and the config model pickers accept LiteLLM `provider/model` names, and `/status` shows the active gateway/mode. Model alias/label resolution moved out of the `Agent` class into `src/models.ts`, and `buildSdkEnv` (`src/agent/sdk-options.ts`) composes the gateway env cleanly with the existing `DISABLE_AUTO_COMPACT` logic. Two guardrails added during review: `/model` and the config picker reject/hide LiteLLM model names when no gateway is configured (instead of silently saving an override the real Anthropic endpoint can't serve), and routing is mode-aware — an `anthropic-compatible` proxy routes all models, while a `chatgpt-subscription` proxy routes only LiteLLM models and lets Claude-model sessions hit Anthropic directly (so an Opus request never lands on a chatgpt-only proxy). The current model is now surfaced in the system prompt.
- **Virtual pet growth & recovery overhaul** (#124). New pets now start as an actual `egg` and hatch into `baby` after 1 day, with slower stage gates: `child` at 7 days, `teen` at 14, `adult` at 30, and `elder` at 180. Care quality — not just raw affection — now drives evolution: a new `care_mistakes` counter feeds an `effective_affection` value (each mistake subtracts 5) that evolution checks read instead of raw affection. When health reaches 0 the pet enters a recovery state where it can't play or evolve until health climbs back to 25, and feed-based affection farming is blocked (food above 90 hunger is ignored; feed affection is only granted below 50 hunger and never while recovering). Recovery state, effective affection, and care mistakes are surfaced through `pet_status`.

### Bug fixes

- **Prevent thinking blocks from leaking to chat** (#128). Tomo streamed SDK partial text deltas straight to Telegram/iMessage without tracking the active content-block type, so thinking-like content exposed through a text-shaped partial event could be delivered as public reply text. Adaptive-thinking display is now omitted for supported Claude Sonnet/Opus models, live streaming forwards only deltas from active `text` blocks, and final assistant aggregation accepts explicit `type: "text"` blocks only — with regression coverage for thinking-block leakage.

### Other

- Bump `@anthropic-ai/claude-agent-sdk` 0.3.150 → 0.3.158 → 0.3.161 (#121, #127).
- Bump `@clack/prompts` 1.4.0 → 1.5.0 (#122).
- npm audit lockfile remediation: resolve vulnerable transitive packages to patched versions (#125).
- Bump dev-dependencies group (#120): `eslint` 10.4.0 → 10.4.1, `typescript-eslint` 8.59.4 → 8.60.0.

## 0.7.0 (2026-05-29)

### Features

- **External MCP server support with harness-managed OAuth** (#114, #115). Users can declare additional MCP servers in `~/.tomo/config.json` under `mcpServers` (also accepted as `mcp.servers`) for stdio, HTTP, streamable HTTP, and SSE transports; optional `mcpAllowedTools` restricts the surface, otherwise all configured tools are exposed. For OAuth-protected remotes (GitHub Copilot MCP, Robinhood MCP, etc.), a per-server `oauth` block drives authorization-code + PKCE with dynamic client registration and a localhost callback; the harness refreshes near-expiry tokens and injects `Authorization: Bearer …` into HTTP/SSE headers at session-build time. Tokens live in `~/.tomo/workspace/secrets/mcp-oauth.json` (mode `0600`), kept separate from `keychain.json` so keychain rewrites don't wipe MCP auth, and never reach the agent. Auth failures are isolated per server — a broken server is omitted with a one-line notice and the session still starts. Discovery follows RFC 9728 `WWW-Authenticate` challenges with a `/.well-known/oauth-protected-resource/...` fallback for POST-only endpoints like Robinhood MCP. The bundled `tomo-system` skill now tells the agent that user-configured tools appear as `mcp__<server>__<tool>` and that it should never ask users for tokens.
- **1M context model options** (#116). New `/model` aliases `sonnet-1m` and `opus-1m` map to `claude-sonnet-4-6[1m]` and `claude-opus-4-8[1m]`. `claude-sonnet-4-6[1m]` is now the default for new/fallback configs. Init/config UI labels, the Telegram command description, README, and `tomo-system/CONFIG.md` are updated to match.

## 0.6.1 (2026-05-28)

### Other

- Default Opus model upgraded from Claude Opus 4.7 to Claude Opus 4.8 (#113).

## 0.6.0 (2026-05-26)

### Features

- **Virtual pet companion** (#111). Tomo now has a pet that lives at `~/.tomo/data/pet.json`. Five MCP tools on `tomo-internal` let the agent interact with it: `pet_hatch` (name and species), `pet_status` (current mood and stats), `pet_feed`, `pet_play`, and `pet_sleep`. Stats (hunger, happiness, energy, health) decay over time; affection accumulates through interactions and drives evolution through six stages: egg → baby → child → teen → adult → elder. A `PetScheduler` runs inside the tomo process and ticks every hour — no cron job setup required. When the pet needs attention (hunger, health drop, evolution), the scheduler sends a notification via `agent.sendNotification()`.

## 0.5.11 (2026-05-26)

### Bug fixes

- **Normalize iMessage image orientation** (#108). iMessage/BlueBubbles forwards iPhone photos with their original EXIF Orientation tag intact and no pixel rotation baked in, so a portrait shot the model saw sideways via iMessage (Telegram's client pre-rotates and strips the tag, so it looked fine there). Normalization is now a buffer-level operation (`normalizeJpegBuffer` in `src/channels/imageStore.ts`) that runs in the channel layer before *either* base64-encoding for the model or writing to disk, so both paths get the same upright bytes — including when image persistence is off. A portrait iPhone shot (orientation=6, 5712×4284 landscape pixels) now becomes a 4284×5712 portrait buffer with orientation=1.
- **Clear iMessage typing indicator on silent replies** (#105). When a turn resolves to a silent reply (`NO_REPLY`), the iMessage typing indicator is now cleared instead of being left running, so Tomo no longer appears stuck "typing".
- **Prevent duplicate `dm:` sessions from `send_message` target casing** (#109). `resolveSendTarget` built DM session keys as `dm:<name>` while the inbound router builds them as `dm:<name.toLowerCase()>`, so a caller using an identity name verbatim from config (e.g. target `"Shuai"`) spawned a parallel `dm:Shuai` session that never received inbound messages. A new side-effect-free `normalizeSendTarget` helper (`src/agent/send-target.ts`) lowercases both identity-name lookups and `dm:` keys, leaving channel keys unchanged.

### Other

- Bump `@anthropic-ai/claude-agent-sdk` 0.3.143 → 0.3.150 (#107).
- Bump dev dependencies group (#106): `@types/node` 25.8.0 → 25.9.1, `tsx` 4.22.0 → 4.22.3, `typescript-eslint` 8.59.3 → 8.59.4, `vitest` & `@vitest/coverage-v8` 4.1.6 → 4.1.7.

## 0.5.10 (2026-05-17)

### Other

- Bump `@anthropic-ai/claude-agent-sdk` 0.2.139 → 0.3.143 (#102). The 0.3.142 release renamed the `TodoWrite` tool to `TaskCreate`/`TaskUpdate`/`TaskGet`/`TaskList`; the allowlist in `src/agent/sdk-options.ts` and the corresponding permissions test fixture were updated to match (#103).
- Bump `grammy` 1.42.0 → 1.43.0 (#101).
- Bump dev dependencies group (#100): `@types/node` 25.7.0 → 25.8.0, `eslint` 10.3.0 → 10.4.0, `tsx` 4.21.0 → 4.22.0.

## 0.5.9 (2026-05-13)

### Features

- **Persistent per-session model switching.** `/model <name>` now writes the selected model into `sessionModelOverrides` in `~/.tomo/config.json`, so the choice survives daemon restarts. The current live SDK process is still closed immediately so the next turn uses the selected model. `/model` now accepts the short aliases (`sonnet`, `opus`, `haiku`) or their known full model IDs, and rejects unknown names instead of persisting typos. The old `sonnet-1m` / `opus-1m` aliases were removed from chat commands and the config TUI.
- **Chat restore for bad config edits.** New `/restore` command restores `~/.tomo/config.json` from `~/.tomo/config.json.bak`, sends a confirmation, and restarts Tomo. Built-in config writers now copy the current config to `config.json.bak` before mutating it, including `/model`, group activation, `tomo config`, and re-running `tomo init` over an existing config.

### Bug fixes

- **Surface SDK model errors in chat.** Some SDK-originated errors, including invalid selected-model messages, arrive as assistant text blocks without stream deltas. Tomo now pushes those assistant blocks into the channel stream before sealing them, so Telegram and iMessage users see the error instead of a hanging turn.

### Docs

- Updated `tomo-system` docs and README with the config backup rule, `sessionModelOverrides` behavior, and `/restore` command.

## 0.5.8 (2026-05-12)

### Features

- **Private memory for DMs only** (#97). New `~/.tomo/workspace/memory/private/` subdir holds memories the agent shouldn't surface in group chats. DM sessions see the full MEMORY.md index and can Read/Write under `memory/private/` normally; group sessions get the index with `private/` links stripped *and* a `PreToolUse` hook that denies any tool call that could reach the dir. The system prompt's privacy section flips per session type so the agent knows the rule. Per Anthropic SDK docs, `PreToolUse` denials bypass `canUseTool` so the guard holds even though Tomo runs in `bypassPermissions` mode. Enforcement evolved across review rounds — final shape uses path resolution + `minimatch` reachability probes rather than substring matching:
  - File ops (Read/Edit/Write/MultiEdit/NotebookEdit): resolved `file_path` must not land inside `memory/private/`.
  - Glob/Grep: pattern tested against synthetic probe paths anchored under `private/` (catches `pri*`, `{public,private}`, `p[a-z]*`, case permutations); Grep also denies basename globs like `-g '*.md'` from any root that can reach private/, because ripgrep applies basename filters at every depth.
  - Bash: denies any command that names `memory` or `private` as a path segment, or that contains the absolute private dir. Shell expansion happens after the hook fires so per-token resolution can't catch `cat memory/pri*/*.md` reliably — Bash on the memory tree is just denied wholesale. Group sessions can still Read public memory files by name (MEMORY.md is already in the prompt).
- **Turn budget warnings at 75% and 90% of `maxTurns`** (#96). The SDK enforces `maxTurns` silently and only surfaces the limit as an error after the fact, so long agent loops would die mid-thought. A new `PostToolBatch` hook counts tool rounds per `send()` call and injects an `additionalContext` system reminder when usage crosses the thresholds — at 75% the agent is nudged to wrap up; at 90% it's told the SDK will abort imminently. Budget resets per user message → response cycle, so a single long turn doesn't poison the next one. `PostToolBatch` fires exactly once per model→tools→model round, which is the right granularity for turn counting.

### Internal

- **Permission logic extracted to `src/agent/permissions.ts`.** `sdk-options.ts` had grown to 405 lines with permission code (canUseTool callback + private-memory guard) accounting for ~45%. Split into a dedicated module so future guards have a clear home; `sdk-options.ts` is back to SDK option assembly and turn-budget nudges.

### Other

- Bump `@anthropic-ai/claude-agent-sdk` 0.2.138 → 0.2.139.
- Bump `@clack/prompts` 1.3.0 → 1.4.0.
- Bump dev dependencies: `@types/node` 25.6.2 → 25.7.0, `vitest` 4.1.5 → 4.1.6, `@vitest/coverage-v8` 4.1.5 → 4.1.6, `typescript-eslint` 8.59.2 → 8.59.3.
- New direct dependency: `minimatch` ^10.2.5 (already a transitive dep) — used by the private-memory guard to evaluate Glob/Grep pattern reachability.

## 0.5.7 (2026-05-10)

### Other

- **Migrate the deprecated `"Skill"` allowedTools entry to the top-level `skills: "all"` option (#94).** SDK v0.2.133 [release notes](https://github.com/anthropics/claude-agent-sdk-typescript/releases/tag/v0.2.133) deprecated passing `'Skill'` in `allowedTools`; the SDK now appends `"Skill"` (or `"Skill(name)"` per entry) to the spawned CLI's `--allowedTools` only when `skills` is defined. Setting `skills: "all"` keeps every discovered skill in `.claude/skills/` invocable with the same surface as before, while shedding the soon-to-be-removed pattern.
- Bump `@anthropic-ai/claude-agent-sdk` 0.2.126 → 0.2.138 (#92). Tracks Claude Code through v2.1.138. Notable from the intervening releases: `resolveSettings()` alpha API to inspect merged effective settings without spawning the CLI (v0.2.136), plus deprecation notices for the `unstable_v2_*` session API → `query()` (not used here) and the `'Skill'` allowedTools pattern handled above.
- Bump `zod` 4.4.2 → 4.4.3 (#93).
- Bump dev dependencies group: `@types/node` 25.6.0 → 25.6.2, `typescript-eslint` 8.59.1 → 8.59.2 (#91).

## 0.5.6 (2026-05-05)

### Features

- **Inbound PDF support** (#89). Both iMessage and Telegram channels now accept PDF attachments and forward them to the agent as Anthropic `document` content blocks (alongside the existing `image` blocks). When `saveInboundImages` is on, PDFs are also persisted to `{workspaceDir}/memory/incoming-documents/YYYY-MM-DD/HHMMSS_{session}_{guid8}[_filename].pdf`, parallel to the image store. New `documentStore.ts` exposes `saveInboundDocument`, `formatDocumentMarker`, `documentMimeToExt`, and `isSupportedDocumentMime`; the supported MIME list is currently `["application/pdf"]`. Anthropic's 32 MB per-PDF cap is enforced by `MAX_DOCUMENT_BYTES`; oversized attachments are dropped with a warn log so memory and disk stay bounded. Size enforcement is layered: each channel pre-checks the declared size hint (BlueBubbles `totalBytes`, Telegram `Document.file_size`) before any HTTP work, then the HTTP `Content-Length` header at fetch time, then a streaming reader cap (`readBodyWithCap`) that hard-stops accumulation past the cap and cancels the underlying stream — so a 100 GB PDF never spikes memory regardless of which size hint is missing or wrong. iMessage downloads PDFs in the same pass as images (one BlueBubbles round-trip), Telegram adds a dedicated `message:document` handler that filters by MIME before downloading. `IncomingMessage` gains an optional `documents?: DocumentAttachment[]` field; `live-session.ts` emits `{ type: "document", source: { type: "base64", media_type, data }, title }` blocks and the agent threads documents through `runWithRetry` and `handleBatchedMessages` mirror to the existing image plumbing. Unsupported document MIMEs on Telegram still surface as a plain text marker so the agent doesn't see "user sent something" without context.

### Other

- Bump `@anthropic-ai/claude-agent-sdk` 0.2.123 → 0.2.126 (#88).
- Bump `zod` 4.4.0 → 4.4.2 (#87).
- Bump dev dependencies group: eslint update (#86).

## 0.5.5 (2026-05-01)

### Features

- **Inbound image marker is now always emitted, with the saved disk path when local storage is on.** Previously, a `[Sent an image]` fallback only appeared when the user sent an image with no caption — captions replaced the marker outright, and the model couldn't see the on-disk file path even when `saveInboundImages` was on. Now both Telegram and iMessage prepend `[Sent an image]` (or `[Sent N images]` for iMessage's multi-attachment messages) to the user's caption, and append `saved to: /abs/path[, /abs/path…]` when storage is enabled. The agent can now reliably know an image was attached and `Read` it from disk for tool work that goes beyond what the inline content blocks support. New `formatImageMarker(intendedCount, savedPaths)` helper in `channels/imageStore.ts`; both channels thread `savedPath` through `ImageAttachment`. Marker reflects intended-image count, so a download failure for one attachment doesn't hide the fact that an image was sent.

### UX

- **Group sessions default to hierarchical LCM compaction.** `config.lcm.groupCompactStyle` now defaults to `"lcm"` instead of `"sdk"`. Group sessions get the same daily/weekly/monthly/yearly rollup nudges, %-based compact prompts, and `tomo-lcm-stats` MCP tool that DMs already had. Set to `"sdk"` to opt back into SDK auto-compact for groups. Existing installs with the field unset flip on next `tomo start`. Rollup nudges for group sessions splice in a "Group scope" line so summaries stay focused on that group's conversation rather than mixing in personal/DM context.
- **`tomo-cron` skill removed; the `schedule_*` MCP tools are now the everyday interface.** The standalone `tomo-cron` skill was redundant once `schedule_create` / `schedule_list` / `schedule_remove` landed on the `tomo-internal` MCP server in 0.5.3. The `tomo-system` skill now briefly mentions the three MCP tools and notes that the `tomo cron …` CLI remains for human debugging (auditing the job store, fixing a stuck job after a restart). Built-in skills list trimmed accordingly.
- **`tomo-browse` skill switched from `playwright-cli` to `agent-browser`.** New skill content is a thin discovery stub pointing at `agent-browser skills get core`, so workflow guidance always tracks the installed CLI version instead of going stale in this repo. Frontmatter description broadens trigger coverage to web automation, exploratory testing, Electron app automation (VS Code, Slack, Discord, Figma), Slack workspace tasks, Vercel Sandbox, and AWS Bedrock AgentCore.

### Bug fixes

- **`lcm compact`: fix write race that could clobber events the SDK appended while `compactSession` was running.** Symptom: when an agent invokes a long-running `tomo lcm daily/weekly/...` via Bash tool, the SDK's `thinking` + `tool_use` events for that very turn could land on disk between compactSession's initial read and its truncate-rewrite, then get wiped by the rewrite. The subsequent `tool_result` then had a `parentUuid` pointing at a vanished tool_use, breaking the chain.
  - Fix: capture the file size at read time, re-read the tail at write time, splice any late-arriving events into the new content, and write atomically via `<path>.compacting.tmp` + `rename`.
- **iMessage typing indicator: stop the flicker.** BlueBubbles' typing decays server-side faster than Telegram's, so the previous 6-second refresh cadence raced the decay and left the indicator visibly turning on/off between ticks during long SDK turns. Three changes: (1) refresh interval dropped from 6 s to **3 s**; (2) added a `tickInFlight` guard so a slow BlueBubbles HTTP server doesn't queue overlapping POSTs; (3) added Tomo-Telegram-style consecutive-error suspension — after 10 consecutive failed POSTs (e.g. Private API helper missing), typing self-suspends with a single `log.warn` and explicitly DELETEs the indicator instead of hammering the endpoint forever. Cross-checked the design against the openclaw bluebubbles extension's typing controller (`openclaw/src/channels/typing.ts`), which uses the same 3 s default and `tickInFlight` pattern.

### Internal

- **Built-in skill prune on startup.** `cli/start.ts` now removes `~/.tomo/workspace/.claude/skills/tomo-*` directories that no longer have a counterpart in bundled `defaults/skills/`. Custom skills (anything not prefixed `tomo-`) are never touched. Without this, retired built-ins like `tomo-cron` would persist forever on existing installs.

## 0.5.4 (2026-04-29)

### Features

- **Group chat rename MCP tool**: `tomo-internal` now exposes `rename_group_chat(target, title)` for explicit user-requested group title changes. Telegram uses Bot API `setChatTitle`; iMessage uses BlueBubbles Private API `PUT /chat/:guid` with `displayName`. Successful renames update Tomo's persisted `chatTitle` immediately so `list_sessions` reflects the new name.
- **Latest-message reaction MCP tool**: `react_to_latest_message(target, reaction, remove?)` reacts/tapbacks to the latest inbound message Tomo has seen in a session since startup. Telegram uses `setMessageReaction`; iMessage uses BlueBubbles Private API `POST /message/react`. Supported cross-channel reactions are `love`, `like`, `dislike`, `laugh`, `emphasize`, and `question`.
- **Telegram sticker sending**: responses can now include `STICKER:<telegram_file_id>` to send a Telegram sticker via `sendSticker`, mirroring the existing `MEDIA:` attachment tag flow.
- **Telegram sticker ingress**: inbound Telegram stickers now arrive as text metadata including `file_id`, optional emoji/set/type flags, and a ready-to-use `STICKER:<file_id>` resend hint.

## 0.5.3 (2026-04-28)

### Features

- **Cron exposed as MCP tools** (#72): `schedule_create`, `schedule_list`, `schedule_remove`. Three deferred tools on the existing `tomo-internal` server, alongside `send_message` / `list_sessions`. Selected over keeping cron Bash-only because (1) ~99% of cron operations originate from the agent, not from a human terminal, and (2) the structured-args path eliminates the class of CLI-flag-default bugs (cf. the `--once` fix in this same release). With tool search default-on in the Agent SDK, the schemas only land in context when the agent searches for scheduling capability — no per-turn cost. Names use `schedule_*` rather than `cron_*` to avoid namespace collision with Anthropic's built-in `CronCreate / CronList / CronDelete` deferred tools surfacing in the same search. Handlers instantiate a fresh `CronStore` per call so they pick up writes from the CLI, the scheduler daemon, or external edits — the on-disk JSON is the single source of truth. The `tomo cron …` CLI is preserved as a parallel surface for human audit/debug.

### Bug fixes

- **`tomo cron add` honours the `at`-default for `deleteAfterRun`** (#71). The `--once` Commander option carried a `false` default, so `opts.once ?? (schedule.kind === "at")` always resolved to `false` and one-time `at` schedules were created with `deleteAfterRun=false`. The store layer's default already does the right thing for one-time schedules; the fix is to drop the CLI default so `opts.once` stays `undefined` when the flag isn't passed and the store's fallback can fire. Observed live: a one-time visa-interview reminder created via `--schedule "at 2026-04-27T09:00"` fired correctly but lingered as a `disabled` zombie in `cron list` instead of cleaning itself up.
- **`schedule_create` invalid-schedule path no longer escapes the handler** (#72). `parseScheduleString` accepts any unrecognized string as `kind: "cron"` (catch-all), and croner throws inside `computeNextRun` on a malformed expression. The original try/catch wrapped only the parse step, so a string like `"this is not a schedule"` passed through to `store.add()` and the croner throw escaped uncaught. The try now covers parse + add together.

### UX

- **`tomo cron list` and `cron add` surface lifecycle** (#71). Each row now reads `(<enabled|disabled>, <once|recurring>)` and the `add` confirmation prints a `Type:` line. The previous output gave no in-CLI signal that a cron expression like `0 19 1 5 *` was about to silently re-fire every May 1 — operators had to grep `~/.tomo/data/cron/jobs.json` for `deleteAfterRun` to audit one-shot intent vs. behaviour. The `tomo-cron` skill doc gains a "one-shot trap with cron expressions" section recommending ISO-date and `in Xd` schedules over date-pinned cron expressions for single-fire reminders.

## 0.5.2 (2026-04-27)

### Bug fixes

- **LCM rollup runner emits one nudge per tick** (#70). Previously stuffed every due promotion into a single `System:` message, which the LLM ran as back-to-back `tomo lcm` Bash calls in one turn — and back-to-back compacts mid-turn race the SDK's in-memory state, orphaning the parent chain. Now sorts due promotions by level (daily → weekly → monthly → yearly) then period (oldest first) and emits only the head; the next heartbeat picks up the next one. Trade-off: backlog drains over multiple ticks instead of all at once. `nudgeText` made singular and explicitly warns against chaining multiple compacts in a single turn.

## 0.5.1 (2026-04-26)

### Features

- **Coalesce queued messages into one turn** (#67). When multiple DMs (or messages in a passive group) arrive while a turn is in flight, they merge into a single follow-up SDK turn instead of firing one turn per message. Lets the agent see `"do X"` → `"wait"` → `"actually nevermind"` together and skip wasted work on retracted requests. Mention-required groups bypass coalescing because per-message mention filtering would be lost. Passive group batches use sender-prefixed lines (`Alice: ...` / `Bob: ...`) plus a header noting the messages came from a group. Each user message still appends individually to the on-disk transcript; only the SDK prompt is merged.

### Bug fixes

- **Telegram NO_REPLY no longer leaks via the streaming first frame** (#66). The streaming placeholder was sent before the model finished, so a NO_REPLY response left an empty/partial message in the chat. `StreamingMessage` now exposes `cancel()`, called in the NO_REPLY path (and the new batched path) after the SDK turn completes — cancels the placeholder before any visible content lands.
- **Channel ingress was serializing against the SDK turn** (#67). grammy's `bot.on(...)` awaits its handler body before reading the next update, and the iMessage dispatch did the same — both then awaited `enqueueMessage`'s task-completion promise, so the channel layer waited a full SDK turn before delivering the next message. Result: messages never piled up in the queue, and the new coalescing was effectively dead in production. Three layers of fix (defense-in-depth): `telegram.ts` and `imessage.ts` dispatch fire handlers without awaiting; `agent.enqueueMessage` returns once queued, not when the turn completes. Regression test models the serial channel-loop pattern.

## 0.5.0 (2026-04-26)

### Features

- **Proactive messaging via `send_message` MCP tool** (#64). New in-process MCP server (`tomo-internal`) exposes `send_message(target, message, mode)` and `list_sessions()`. Two modes: `delegate` (default) hands the request to the recipient session's Claude as a system message — that Claude composes the actual message in its own voice with full local context (participant names, recent conversation, group tone); fire-and-forget via the existing `handleCronMessage` primitive, the user observes the outcome directly in the recipient channel. `direct` posts verbatim text via `Channel.send()` without triggering a recipient Claude turn — best for factual broadcasts and self-targeted mid-loop progress updates. `list_sessions` returns identities and active groups with `chatTitle` + `participants` metadata, both now persisted on `SessionEntry` in `_sessions.json` (existing group entries populate on next group activity).
- **Configurable `maxTurns`, default raised to 50** (#64). The Agent SDK `maxTurns` ceiling (one turn ≈ one tool-use round) is now read from `config.maxTurns` instead of being hardcoded to 30. Override via `maxTurns` in `~/.tomo/config.json` or `TOMO_MAX_TURNS` env.
- **`canUseTool` callback grants writes under `<workspaceDir>/.claude/skills/`** (#64). The SDK's `bypassPermissions` mode does not actually exempt `.claude/` writes despite the docs implying it does, so creating/editing skills via Edit/Write hung on a permission prompt with no UI to approve. A narrow callback now auto-approves writes under the workspace's `.claude/skills/**` (Write/Edit/MultiEdit/NotebookEdit, plus Bash commands targeting that path); everything else that reaches the callback is denied with a descriptive message.
- **Per-Telegram-group passive listen mode** (#64). New `channels.telegram.passiveGroups: string[]` config field accepts a list of group chatIds. In those groups, Tomo sees every message (no `@mention` required) and decides via `NO_REPLY` whether to respond — same shape as iMessage groups have always behaved. The typing-indicator skip and error-message suppression in `handleMessage` are generalized via a single `isPassiveListenGroup(channel, chatId)` helper. iMessage groups remain implicitly passive (no config needed).
- **Group context moved into the system prompt** (#64). The "you are in <title>, participants are X, listen mode is passive, NO_REPLY for noise" instructions previously injected as a one-time runtime turn via `updateGroupContext` are now part of the per-session system prompt block (under a new `## Group Chat Context` heading). Survives LCM compaction — earlier the rules could be summarized away, after which Tomo would start replying to passive-group chatter. `updateGroupContext` is now pure persistence (participants + title to `_sessions.json`); no more per-new-participant Claude turn cost. Snapshot of participants in the prompt is from session-creation time; new joiners are still cued by the `<sender>: <text>` message format.
- **Tool result events logged with originating tool name** (#64). Previously `consumeEvents` handled assistant `tool_use` blocks but silently dropped user `tool_result` blocks, making it impossible to tell from the log whether a failed tool call was harness-rejected vs the model misreading. Adds a `pendingToolNames` map (tool_use_id → name) on `LiveSession` so result lines can be labelled, plus `summarizeToolResult` truncating to a 500-char readable line. `is_error` is surfaced at INFO level so failures stand out.

### Other

- **`cli --version` now reads from `package.json` at runtime** (#64). Resolves the long-standing drift risk flagged in `0.4.1`: `src/cli.ts` previously hardcoded the version string and required a parallel update on every release bump. Now derived from `import.meta.url` → `../package.json`, so the package.json bump is the single source of truth.

## 0.4.2 (2026-04-24)

### Bug fixes

- **LCM past-day rollups no longer stuck** (#58). `DAILY_FRESH_TAIL = 32` (the guard that preserves warm context when rolling up today) was being applied to past days too — any past day with ≤32 raw events returned "No events found" and never promoted, even as the `RollupRunner` kept nudging every tick. Gate the fresh-tail branch on `resolvedPeriod === today`; past days compact in full. Observed in-session: dailies 04-08 (28), 04-11 (32), 04-15 (10), 04-16 (11), 04-19 (15) all stuck.
- **LCM nudges past days with leftover raw after a daily block** (#59). `findDuePromotions` previously skipped any past day whose `daily <day>` tag already existed, even when extra raw events sat outside that block. Observed: `daily 2026-04-22` absorbed ~408 events, then 238 more accumulated after and never got swept up. Now flags past days that have raw events regardless of existing block, with a floor of 8 events to suppress small residuals. Rebuild semantics of `tomo lcm daily --date <day>` absorb both the existing block and the leftover raw.

### Documentation

- **Realistic LCM summary target lengths for bilingual use** (#60). Original targets (daily 300–1000 tok, weekly 500–1500, monthly 1000–2000, yearly 1500–3000) assumed pure English; in bilingual Chinese/English practice CJK characters tokenize ~3× denser, so real summaries consistently ran 3–6× over target. New ceilings: daily 1,000–2,500, weekly 2,000–4,000, monthly 3,000–6,000, yearly 5,000–10,000 tokens. Hierarchy compression ratios still hold (~3–5× per level). Also removed a stale "hot-tail > 40 events" line in `SKILL.md` that predated the context-% nudging.

### Other

- Bump `actions/upload-artifact` 4 → 7 (#54).
- Bump dev dependencies group: 4 updates (#55).

## 0.4.1 (2026-04-19)

### Features

- **Persist inbound images to disk** (#57). Every image received via iMessage or Telegram is now additionally written to `<workspace>/memory/incoming-images/YYYY-MM-DD/HHMMSS_<session>_<guid8>.<ext>` at download time, in addition to the existing base64 inlining into the SDK event. Previously images lived only in the session archive and vanished from the agent's view on compaction. New `saveInboundImages` config flag (default `true`) gates the behavior; set to `false` in `~/.tomo/config.json` to disable.

### Other

- `cli --version` synced to `0.4.1` (was stale at `0.3.7` across 0.3.8 – 0.4.0 releases). Still hardcoded — a follow-up to read from `package.json` at runtime would prevent this drift recurring.

## 0.4.0 (2026-04-17)

### Features

- **Hierarchical block rollups for LCM**. New `tomo lcm daily|weekly|monthly|yearly` subcommands auto-resolve the calendar period and event range, tagging each summary with a canonical `blockTag` (e.g. `daily 2026-04-17`, `weekly 2026-W16`, `monthly 2026-04`, `yearly 2026`). Each level consumes the one below — weekly rolls up 7 daily blocks into one, monthly consumes weeklies, yearly consumes monthlies. Steady state for a long-running session is bounded at ~30 summaries regardless of age.
- **Rebuild semantics on daily blocks**. Running `tomo lcm daily` mid-day replaces the existing `daily YYYY-MM-DD` block with a fresh summary that absorbs any new raw events since the last write. Safe to run multiple times per day.
- **Automatic promotion detection**. A new `RollupRunner` scans active sessions hourly (daytime only) for completed calendar units with un-promoted children. When found, it injects a `System:` nudge to the agent describing which rollup commands to run. Idempotent — catches missed Mondays on Tue/Wed.
- **Hot-tail cap hysteresis**. After each turn, if today's raw (non-summary) event count exceeds 40, the harness nudges the agent to run `tomo lcm daily` to compress. Debounced at a low-water mark of 24 so it doesn't thrash.
- **New skill docs** (`defaults/skills/lcm/SKILL.md`, `DAILY.md`, `WEEKLY.md`, `MONTHLY.md`, `YEARLY.md`) explaining the block-rollup mental model and style guidance per level. The time-range `compact` command is now documented as an escape hatch for surgical middle-range compactions.

## 0.3.10 (2026-04-17)

### Bug fixes

- `lcm compact`: archive compacted events to `_archive_<sdkSessionId>.jsonl` always, matching `store.searchArchive()` and `prune-tools`. Previously when `--channel-key` was passed the archive went to `<channelKey>.jsonl`, colliding with the live transcript namespace (e.g. `dm:shuai.jsonl` next to `dm_shuai.jsonl` — two files, different schemas, same directory).

## 0.3.9 (2026-04-17)

### Bug fixes

- `lcm compact`: re-parent every post-range event whose `parentUuid` pointed into the removed range, not just the first one. Previously only the first post-range user/assistant event was re-linked to the summary, leaving any sibling events (tool chains, split assistant content blocks, attachments) orphaned. On SDK resume those broken links caused the chain walker to skip the compact summary entirely — summaries were written to disk but never reached the API.
- `tomo restart`: wait for the old PID to exit and a new one to come up (up to 60s) before reporting success, and fall back to a direct SIGTERM if the running tomo wasn't actually the launchd-managed instance. Previously `launchctl kickstart -k` returned immediately; the CLI printed success while the old process was still draining, and in some cases the signal never reached it at all.

### Other

- `scripts/`: add one-shot session recovery utilities (`repair-session.ts`, `prune-session.ts`, `compact-session.ts`) for sessions that got damaged by the pre-fix compactor or grew too big to resume through the agent.

## 0.3.8 (2026-04-16)

### Features

- Default Opus model upgraded from Claude Opus 4.6 to Claude Opus 4.7 (#45).

### Bug fixes

- Message isolation: user messages, cron triggers, and continuity heartbeats now share a single FIFO queue per session. Previously only user messages were serialized, which let concurrent cron/heartbeat ingress stomp on an in-flight user turn's `currentRequest` slot inside `LiveSession` and cause response hijacking + 5-minute timeouts.
- Bump per-`send()` timeout 5m → 10m to accommodate longer tool-using turns.

## 0.3.7 (2026-04-12)

### Features

- `tomo update` — check for new versions, install, and restart in one command
- `tomo config` — add cost analysis view with per-session spending breakdown (#43)
- Version notification now tells users to run `tomo update` instead of manual npm commands

### Other

- Add code coverage and CodeQL security scanning (#42)
- Add `.nvmrc` for consistent Node version
- Add Dependabot for weekly dependency updates (#36)
- Bump commander 13.1.0 → 14.0.3, pino 9.14.0 → 10.3.1, croner 9.1.0 → 10.0.1, @anthropic-ai/claude-agent-sdk 0.2.92 → 0.2.104
- Fix npm publish workflow for OIDC trusted publishing (#31, #32, #33, #35)

## 0.3.6 (2026-04-11)

### Features

- `tomo backup` — create, list, and restore backups of config, workspace, data, and SDK session files
- 14-day rolling retention, atomic writes (`.tmp` + rename), and custom skills included in backups
- Restore blocks while daemon is running and preserves `.claude/` directory
- Backup commands documented in `tomo-system` skill

## 0.3.5 (2026-04-10)

### Features

- Cron jobs now target a single required `--session <key>` flag instead of `--channel`/`--chat-id`, so the agent can schedule reminders that fire back to any session — DM, unified identity (`dm:<name>`), or group chat — just by passing the `Session key` from its system prompt
- Agent's system prompt now shows `Session key: <key>` under the SESSION block (was `Channel key`)
- Identity changes in `tomo config` eagerly rewrite matching cron jobs: creating or editing an identity moves per-channel cron jobs onto `dm:<name>`, and removing an identity moves them back to a concrete per-channel key — no stale pointers after migration
- New `IdentityRouter.deriveReplyTargetFromConfig` fallback lets a `dm:*` cron fire correctly even before the identity has ever received a message (derives the reply target from `replyPolicy` + `identity.channels`)
- Commit and PR attribution via the SDK's native `settings.attribution` field — tomo now stamps `Made by [Tomo](https://github.com/shuaiyuan17/tomo)` on commits and PRs it creates
- New `tomo-system/CONFIG.md` level-2 skill reference: full `~/.tomo/config.json` example with every supported field, type table, `replyPolicy` options, env-var overrides
- `tomo-cron` skill doc explains where reminders get delivered and when to pass `--session $SESSION_KEY` (the "remind me" vs "remind us" heuristic)

### Bug fixes

- `tomo restart` now recovers when the LaunchAgent plist is on disk but the service isn't loaded (e.g. after `tomo stop`) — `kickstart` falls through to `bootstrap` automatically instead of failing with `Could not find service`
- `tomo restart` with autostart disabled now returns a clear `Autostart is not enabled…` error instead of a raw launchctl failure

## 0.3.4 (2026-04-09)

### Features

- Start Tomo automatically when you log in (macOS) via a LaunchAgent at `~/Library/LaunchAgents/ai.tomo.plist`
- Prompt to enable autostart during `tomo init`; toggle later from `tomo config` → Autostart
- Add `tomo uninstall` command that stops the service and removes the login-item (keeps `~/.tomo/` data)

### Bug fixes

- `tomo stop` and `tomo restart` now route through `launchctl` when autostart is enabled, instead of killing the pidfile'd process (which `KeepAlive` would have respawned)

## 0.3.3 (2026-04-09)

### Features

- Add startup disclaimer about AI risks, prompt injection, and allowlist hygiene
- Prune base64 images in `prune-tools` LCM tool

### Bug fixes

- `prune-tools` now prunes `toolUseResult` previews and triggers a session reload after pruning

## 0.3.2 (2026-04-09)

### Features

- Channel-aware timestamps in session context
- `/status` command
- `prune-tools` LCM tool for trimming tool-result bloat
- Skill auto-sync on startup (defaults copied over on upgrade)
- ASCII banner

### Bug fixes

- Improve auth check error message to mention usage limits

## 0.3.1 (2026-04-09)

### Bug fixes

- Lazy-load config in the `lcm` CLI so `init` and `status` don't crash on fresh installs
- Fix compaction session reload by using the SDK's `close()` method
- Fix Telegram flush race condition and expand test coverage
- Clarify context stats timing in `lcm` and system skills

## 0.3.0 (2026-04-08)

### Features

- iMessage support via BlueBubbles, with multi-channel session routing
- Per-channel allowlists to restrict who can message Tomo
- Group chat support with activation via a secret passphrase
- Interactive `tomo config` TUI for managing settings
- Collect Telegram user ID during `tomo init` and manage the allowlist from the TUI
- Resolve iMessage sender addresses to contact names
- Per-session message queue to prevent LiveSession contention
- Config TUI: session picker when binding DM chat IDs, and all 5 model variants listed (including 1M context)
- Default model is now Sonnet 4.6 (non-1M) for new users

### Bug fixes

- Match iMessage allowlist and identity entries by phone number or email
- Normalize identity session keys to lowercase
- iMessage groups: skip typing indicator and suppress error messages
- iMessage groups: treat all messages as mentioned with silence guidance

## 0.2.1 (2026-04-08)

### Features

- Add context window breakdown by category to session metadata
- Auto-nudge agent to compact when context hits 80%

### Bug fixes

- Surface API errors to Telegram instead of silently swallowing
- Split cost log into per-turn and cumulative session total
- Fix totalCostUsd double-counting in session stats

## 0.2.0 (2026-04-08)

### Features

- Add LCM (Long Context Management) tools for context compaction and archive search
- Enable 1M context window beta support
- Auto-reload session after compact
- Add `migrate` command

### Bug fixes

- Auto-restart Telegram polling when it dies silently
- Fix image support and add timeout
- Always overwrite default skills on startup

### Other

- Update browse skill: headed mode, persistent profile, named session

## 0.1.4 (2026-04-07)

### Features

- Streaming input mode with session stats
- Add continuity heartbeat system
- Add media sending and browser skill
- Add `/model` command and proactive memory
- Auto-sync default skills and files on startup

### Bug fixes

- Fix `MEDIA:` tag showing in streamed messages

### Other

- Add GitHub Actions CI (Node 22 & 24)

## 0.1.0 (2026-04-06)

Initial release.
