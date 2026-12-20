# Local web chat

- `tomo start` starts the web UI on **127.0.0.1:9465** and prints the private access link (with `?t=<token>`); `tomo web` prints it again (`--open` opens it); it is also in `~/.tomo/web-access.log`. The page strips the parameter from the address bar and uses an HttpOnly cookie thereafter.
- It works without a messaging channel ("Just the web UI for now" in `tomo init`), but only answers what you send: scheduled tasks, reminders and owner notices have nowhere to go until you add Telegram or iMessage (`tomo config` → Channels).

```json
{
  "web": {
    "enabled": true,
    "port": 9465
  }
}
```

- The web chat is always the owner's DM session (`dm:<owner.name>`). With no owner configured, chat stays disabled (`owner_setup_required`) until one is set and Tomo restarts. `web.ownerIdentity` is read only for older configs with several `identities`, to pick the owner.
- `enabled: false` disables the UI. Invalid web settings disable only the UI and emit a diagnostic.

## Conversations

### Sending and the turn

- A message sent while Tomo works shows at once (Queued). In the owner DM it joins the running turn when that is the owner's own private reply turn (like a mid-turn iMessage); otherwise it waits in the session queue.
- A joining message handed to the model is never retried: if the turn fails, or a restart cuts it before the model took it in, it reads "outcome unknown" (it may have run). Once taken in (echoed into the turn, or read by a turn of its own), a restart that cuts the turn ends it as Completed.
- Owner messages use the DM session, Agent queue, SDK, delivery filters and transcript. Replies to browser input go to the browser; channels and scheduled notifications keep their destinations.
- Groups are read-only (history and recorded context use). Browser group writes are refused by the HTTP service and the daemon.
- **Stop** replaces Send while a turn runs and the composer is empty (typing brings Send back; a mid-turn send still joins or queues). `POST /api/v1/stop` (CSRF, epoch, owner) calls the SDK's `interrupt()` on the owner conversation's live session, whichever channel started the turn:
  - the turn ends at the next checkpoint and settles with what it had said; delivered text is not recalled; nothing is an error;
  - the session and its background tasks stay (the owner session declares `perTaskStopAffordance`, without which an interrupt kills background agents);
  - a scheduled job's run is recorded as interrupted, never finished: a one-shot is parked (kept, disabled) and Tomo asks whether to run it again; a recurring job waits for its next slot. Never re-run on its own.
- **Status line** (above the composer), from the SDK, of the moment (a new turn clears it, a reload starts without it):
  - `Retrying 2/10 · claude is overloaded` (`api_retry`); `Bash · 42s` for a call over ten seconds (`tool_progress`, forwarded at most every ten seconds per call; the page counts between); a refusal that continued on a fallback model.
  - After the turn, where the SDK said more than done/failed: `Stopped`, the typed API error (`Claude login expired. Send /login to sign in again — not answered`, usage limit, billing, overloaded…), or which model declined. Text from a refused attempt is not retracted (blocks are delivered and recorded one by one).
  - Destructive colour only while reporting a failure (not sent, delivery failed, outcome unknown, interrupted, a typed API error, an unanswered refusal); never for progress, `Stopped`, `Completed` or the group read-only note.
- **Prompt suggestion**: after a turn the SDK may predict the owner's next message (`promptSuggestions`, only for the owner DM while the web UI is on). One quiet chip above an empty, idle composer, in the room always left under the last message, so nothing moves (one line, cut; not while the status line speaks). Clicking fills the composer, sends nothing. The next turn withdraws it. A leading harness stamp is stripped.
- Replies appear one completed content block at a time. Tool activity shows names and status from attributed watch events; arguments and results are omitted.
- A turn that ended with `NO_REPLY` (silent by choice, or stopped before saying anything) shows nothing of its own; its tool rows and reactions stay. A failed turn records and shows its error. A silence never counts as new for the jump pill.
- History is the canonical transcript, including silent replies and failed deliveries; it is not a read receipt. Request status reports web delivery failure separately.

### Trace lines

- A turn's steps are **Trace** lines (`web/src/components/ui/trace.tsx`), the same in the chat and the task view: icon, title, optional description (a duration such as `4s`, a count), state (running shimmers; failed is in the error colour and says so to a screen reader). Each opens in place.
- A folded run of calls is summarised by what they did, in order of first use ("Read 3 files, ran 2 commands, edited a file"). While running, the step shows only the latest call's title, shimmering, behind Tomo's mark drawing itself (still under reduced motion), and the elapsed time; the summary replaces it when the turn ends.
- A Bash call is titled by the model's description ("Run the test suite"), the command inside the row; other calls keep their summary (`Read src/web/http.ts`). Other MCP calls: `server · tool "first string value"`.
- **To-dos.** The SDK's `TodoWrite` is one line per turn, "To-dos · 3 of 7 done", showing the turn's latest list (a failed call changed nothing) where the first was written. It opens to in progress (its `activeForm`, shimmering while the turn runs), left and done; open while the turn runs, folded after unless toggled. Parsed on the server (`todoList` in `src/web/sdk-transcript.ts`): at most 50 entries ("+N more"), 400 characters each, scrubbed, and redacted in the chat like tool output. A `TodoWrite` of another shape stays a tool row.
- **Tomo's own tools** (`mcp__tomo-internal__…`): a sentence with an icon and the outcome ("Started s12 · Activity cards", "Listed to-dos · 12 open"); the fold counts them in words ("fed the pet, checked a task").
  - A failure shows the tool's own reason (English, without its `x failed:` prefix); a call that returned but did nothing says so in warn.
  - The server parses them (`src/web/activity.ts`): `activity` from the raw input, before the INPUT pane's 4,000-character clip, field by field, clipped (200 characters a line, 2,000 a text) and scrubbed; `outcome` / `reason` from the result text, in `pairOutputs`. Tests run the real handlers through the parser, so a wording change fails a test.
  - Unreadable, or a kind the page does not know: the plain line. A call reaching `memory/private` in a group gets no `activity`.
- **Activity cards** (`web/src/activity-card.tsx`): calls that left something behind are a card, never folded (it splits a run of lines like text).
  - `task_spawn`: id, title, model, brief; the footer shows what the task does *now* (live by id from the rail's list) with **Open task** (opens it in the rail). Waiting reads Waiting, Needs you reads Done, without the alert or the ask: Tomo already brings those to you, and the rail and task page keep the mark.
  - `task_message`: the note, whether your message went with it, held / queued / lifted a pause.
  - `task_cancel`; `send_message`: destination by conversation name and channel, the message, files as chips; a delegated one says it asked that conversation to write; a direct message to the conversation on screen is a one-line card.
  - `todo_add` / `todo_resolve`: a line per call (what it did to which to-do, struck through once closed or dropped, next step, who it waits on, review date, evidence, or snooze); consecutive calls merge ("To-dos · added 1, closed 2", three lines before **N more**); a failed call is a red line.
  - `schedule_create`: name, when it runs in your zone (or interval / cron and next run), message, delivery, job id, **Open in Cron**.
  - `request_permission`: read or write, path, reason; the footer says only that it went out or was already allowed (the card does not follow the answer). `request_credential`: name, purpose, the channel asked on; never the value.
  - Memory writes (`memory_write`, `memory_str_replace`, `memory_append`, `memory_move`, `memory_delete`) merge like to-dos ("Memory · 3 changes · 1 failed"): a line each with the path, linking to `#study/memory/<path>` (not under `private/`, which the Study does not open; not a path the card cannot show exactly), then the edit (old → new, 80 characters each), lines added, new or replaced file, or the move; a refused one is red with the store's reason; a save over the core file's budget carries the tool's note in warn. `memory_read`, `memory_list`, `memory_search` are lines ("Read travel.md · 12 lines", "Searched memory for “kyoto” · 3 matches").
  - In a group's conversation every memory call keeps only its path(s), its output is withheld, and it has no card (whether a path reaches `private/` can hinge on a link that changes later).
  - At most six cards a turn: from the seventh, the rest of the turn folds under **N more activities**.
  - States: running (mark, shimmer, time so far), done, failed (destructive outline, the tool's reason); returned-but-did-nothing in warn; no result once the turn is over says so and claims neither way.
  - `{}` opens the raw data: each call's full name, id, time, INPUT and OUTPUT as served (4,000 characters, secrets masked, the panel says so), copy buttons for the id and the call as JSON; it stays open across paging and live updates.
  - A subagent's calls carry no `activity` (results not paired), so they stay lines.
- **Sources**: one folded line under a turn's tool lines, listing each `WebFetch` URL and each link its `WebSearch` results named (Claude Code's `Links:` lines, or `search_result` blocks) once the call succeeded, deduplicated by URL, with title when known and host. Links follow the markdown rule (http/https, new tab, `rel="noopener noreferrer"`, nothing fetched until clicked, no favicons). Server limits: 20 links per result from its first 256 KiB, URLs 2,048 characters, titles 200, 50 sources a turn; a URL the redaction would change (a token in its query) is left out; a withheld output's links are withheld.
- A background task reporting back (the SDK's task notification) is its own step: "Message from subagent · <description>" opening to its report, or "Background task · …" for a shell. A subagent's own call is "Subagent · <what it was sent to do>", its result labelled Report. Both bounded and scrubbed like tool output. In the main chat a report naming `memory/private` is withheld whole (best effort: a report can quote private content without naming it).
- **Thinking** (`showThinking`): a block the daemon marks with `💭 ` is a folded, muted "Thinking" row in the sans, never the reply. A live block is thinking as a whole; in a recorded turn the row runs to the first single line break, so thinking with its own single break ends early and the rest shows as text (`splitThinking`). Inline tool calls never include thinking.

### Motion in the chat

Rules: `web/AGENTS.md`, "The chat" and "Motion".

- Until a running turn shows a step or word, three dots rise in turn under the last message, in the gap it already leaves. A history still loading shows a pulsing outline of an exchange. Both wait 300 ms.
- Only what is new comes in (a sent bubble, a reply block, another channel's message): a 260 ms fade while the conversation glides up, or a 12 px rise in a conversation shorter than its view; once, to the end, even if the bubble is swapped for its recorded copy mid-rise. History never animates (load, reload, conversation change, "Load earlier").
- Durations are the `--motion-*` tokens in `web/src/styles.css`; under `prefers-reduced-motion` nothing animates.

### Scrolling

Scrolling never moves you against your intent.

- Opening or reloading lands on the last question with its answer below (or the end, when that exchange fits).
- A message you send moves near the top, under a slice of the previous one; the reply grows below, and once it fills the screen the view follows its end.
- The view follows only while you are at the end. Scrolling up (wheel, touch, keys, scrollbar) or jumping to a quote lets go; a new message, even a channel's new question, does not pull you.
- "Load earlier messages", pictures loading and tool groups opening keep your place.
- With content below and something new or the end out of view, a pill above the composer says "2 new messages" and jumps to the end (following again); focus stays in the conversation. Jumps are instant with reduced motion.

### Message meta and layout

- Each message shows its time ("6:32 AM", full date in the tooltip) and channel (Web, Telegram, iMessage), each only when it changes from the row above that shows: time after five minutes or a new day, channel when different (a pilled tapback, or Tomo's silence after one, does not count). Hidden meta keeps its place and shows on hover, focus, or tap on touch.
- A day divider ("Today", "Yesterday", a weekday within the week, else the date) sits above the first row (outside the rows, so "Load earlier" only changes its text) and where the day changes, drawn at the end of the earlier row, so no row changes at its top. A message waiting after the history (interrupted, kept until resent or dismissed) never announces an earlier day; a row that shows nothing announces none.
- Owner conversation: your messages on the right, no name, bubble as wide as its text (70% of the column at most, 85% on a phone; pictures, files and quote inside, reaction pills on its lower edge), time and channel in a small line under it; your tapback lines on the right too. Tomo's replies take the whole column. In a group all messages stay left under "Participant" (the transcript does not say which are yours).
- Tables scroll sideways rather than break a word.

### Text and markdown

- Single line breaks are kept (as typed in iMessage); code blocks and lists are unaffected.
- Emphasis and strikethrough beside CJK follow the CJK-friendly flanking rule (`micromark-extension-cjk-friendly` and its `-gfm-strikethrough` sibling): `**要点：**后面的话` is bold to the colon, `~~旧的。~~新的` is struck. Only for a run with a CJK character beside it: `**(note):**word` stays as typed, `_` inside a word stays literal in any script.
- A fenced code block has a copy button (top right, on hover or focus, always on touch) copying the code exactly, and a quiet label when the fence names a language. No syntax highlighting in chat markdown: available highlighters use inline `style` or `<style>`, which the CSP refuses.
- Tool input/output panes are plain text, each with a copy button for the whole pane (not just what shows before "Show more").

### Pictures and files in messages

- Images and stickers from a channel are thumbnails (at most 20 a message, "+N more"); click for full size. Several pictures page in message order with ← →, the side buttons, or a drag (the picture follows; let go far enough or flicked fast, it carries on at that speed while the next springs in; else it springs back; the ends give a little), "2 / 4", stopping at the ends.
- Documents and files are a named card, never the stored path. A file card (the owner's, or one Tomo sent with `MEDIA:`) opens in an overlay like the image view: Markdown rendered like a message (no raw HTML, no remote images, safe links), other text (`.txt`, `.log`, `.json`, `.csv`, code…) as monospaced text, the first 512 KB of a longer file with a note. Anything else is downloaded; Download is always on the card and in the overlay. The page reads bytes with `fetch` and never navigates to a route.
- A PDF opens in the browser's viewer in a taller overlay: an iframe of `GET /api/v1/sessions/:id/pdf?path=` (owner's file) or `?sent=<id>` (Tomo's), framed as the Shelf frames one (`web/src/pdf-frame.ts`). Not on a touch screen (`pointer: coarse`) or with `navigator.pdfViewerEnabled` false: there it opens in a new tab from a `blob:` URL. A `.pdf` that is not one says there is no preview. The route has the file or outgoing route's gates plus a `.pdf` name and bytes starting `%PDF-`; to the page's iframe (Fetch Metadata as `/api/v1/shelf/pdf`) it serves the PDF as that route does (`application/pdf`, `nosniff`, inline, `no-store`, `shelfPdfCsp`, unsandboxed only for `viewer=webkit`); to a fetch only `204` or 404; anything else is refused.
- `GET /api/v1/sessions/:id/file?path=` (cookie and `x-tomo-request`) serves an owner's file only when named by a served history page's leading file or document marker of an inbound message, with the session's channel-chat prefix, real path under `memory/incoming-files` or `memory/incoming-documents` (not `memory/private`), a single link, at most 2 GB (streamed); always `application/octet-stream`, `Content-Disposition: attachment`, `nosniff`, `sandbox` CSP, `no-store`.
- `/api/v1/sessions/:id/media` serves images (cookie, same-origin image fetches only, `no-store`). Transcripts keep no attachment record, so an image is served only if a history page this process served for that visible session named it in the leading marker of an inbound Telegram or iMessage message, its name has that session's channel-chat prefix, its real path is under `memory/incoming-images` (not `memory/private`), it has a single link, its bytes are a PNG/JPEG/GIF/WebP/HEIC signature matching its extension, and it is at most 20 MB.
- iMessage replies show the quoted message as a small card; clicking it scrolls to and highlights the original when it is in the conversation.
- Copies of what Tomo sent (`memory/outgoing-images/`, `src/web/outgoing-media.ts`) are kept 90 days and 1 GB in all, oldest first; an older message shows them as gone.

### Attachments, replies and reactions

- **Attachments** (owner conversation): up to 6 a message, each uploaded as added (`POST /api/v1/uploads`, raw body) with progress and Retry (the whole file; no resuming). An image up to 20 MB goes to the model; any other file, or a larger picture, up to 2 GB is kept and handed over by path. Limits are in bootstrap (`capabilities.maxImageBytes`, `capabilities.maxFileBytes`); over them `413 too_large`, a full disk `507 no_space` ([channels.md](channels.md#files)). Written as it arrives (`data/web/uploads.partial/`, then `uploads/`); a half-sent one is removed at once. A transfer may take 10 minutes plus its size at 64 KB/s and is cut after 30 s without a byte. `tailscale serve` streams it; another proxy needs its body-size and timeout limits raised.
- **Reply and react** (owner conversation). Hovering a message (always on touch) shows actions adapted from AI Elements' `MessageActions` (`web/src/components/ai/message-actions.tsx`): **Reply**, **React**, **Copy** (text without Tomo's markers or thinking). A group shows Copy only. Both reach the agent exactly as the iMessage gesture does (`src/channels/text-utils.ts`):
  - Reply: a "Replying to …" chip (Esc or × cancels); the next message carries `reply: {text}` and is handed over as `[replying to: "<first 60 code points>"] <text>`.
  - React: the six iMessage tapbacks. A reaction is a message of its own (`reply: {text, reaction}`, no text or attachments), handed over as `[reacting to: "…"] [tapback: love]`. It never touches the draft or moves the view.
  - The quote is the message's text without markers, at most 2,000 characters; the request keeps 200 code points for its pending bubble, and the journal keeps that copy until the request settles, so an interrupted reply or reaction can be resent as it was.
  - A tapback record (web, iMessage tapback, Telegram reaction) is a pill on the message it reacted to (found like a reply quote), carrying its own time, channel, and day when not today (in its label; beside the emoji on hover, focus or tap). It gets a line of its own ("👍 You liked “…”") only when no pill says it: message not loaded; quote fits several messages (a pill would be a guess); with older history unloaded, a quote under 24 characters; a later tapback replaced it (even one still sending); or it is still sending or awaits Resend / Dismiss.
  - One reaction per sender per message, the latest winning. Taking one back is not offered: the transcript is append-only and iMessage does not report removals.
- **Tomo's reactions on web messages**: `WebChannel.reactToMessage` takes the request id the message came under, publishes a `reaction` event, keeps the last 256 in `data/web/reactions.json` (bootstrap `reactions`; unreadable file: left alone, reactions in memory only). A pill tagged with the agent's name. `match` (substring targeting) is not supported on the web (no recent-message ring).
- **Tomo's reactions on other channels' messages** are stored nowhere for the page. When `react_to_message` succeeds on a message that came in since Tomo started, the result names it (`Target: {"channel","at","text"}`: channel, transcript `timestamp` (the provider's), first 60 code points of the transcript text with a group line's sender in front; read as `outcome.reacted`), only to the conversation whose transcript holds it, and to a group summoned into the owner's chat only for that group's messages. The page pins it to the one message with that channel and time whose squeezed text equals those words, or starts with them when cut at 60; else nowhere (no target, not loaded, or two could fit: `agentReactCalls` in `web/src/reactions.ts`). One per message, latest winning, a removal taking it back. A web message's stays the daemon's record.

### Tasks rail

- **Tasks** (right sidebar). The topbar checklist button pins or collapses it (remembered per browser). Its badge counts sub-sessions that ask something of you (warn colour), else running tasks; the number rolls on a count change, not when the badge switches what it counts; the button's name says which. At 1024 px or less it slides over the conversation.
- Lists running subagents and background tasks for the owner DM and each group, under a small-caps label per conversation (a long name cut to one line); nested tasks indented; watchers and ambient tasks hidden unless **Show watchers**. The list offers no actions.
- A row: state mark and title (two lines, then cut; whole in the tooltip). A subagent or command has one small line: type, model when known, state in words, elapsed (`Explore · Working · 1m 35s · background`); type and model are cut, state, time and the `background` tag never (they wrap to a second line). SDK progress adds the latest step (two lines at most). A shell command is its short form in mono.
- Marks differ in shape (`web/src/status-mark.tsx`): breathing halo for running (still under reduced motion), the dot alone for a sub-session between turns, hollow ring queued, pause for waiting on something external, filled "!" for waiting for you or Needs you, check done, cross failed, dash stopped / cancelled / ended. The state is always also in words.
- `background` tag: a task still running after Tomo replied (in the SDK's background set); a task the turn waits on has none.
- A finished task stays about a minute (Done / Failed / Stopped / Ended). [`/tasks`](commands.md#tasks) reads this board for one chat, plus finished tasks kept for the day (never sent to the browser).
- Source: the SDK's `background_tasks_changed` (REPLACE) set plus `task_started` / `task_progress` / `task_updated` / `task_notification`; prompts never carried. Only sessions the browser can read: groups, and the one DM key the catalog shows as the owner conversation. The reconnect snapshot is complete, with shortened descriptions and summaries.
- At most 128 tasks: running first (watchers last), shared fairly across conversations; one that does not fit appears when there is room. Narrow, the overlay takes focus until closed, Escape closes.
- Subagents show a model-written progress line about every 30 s (`agentProgressSummaries`, forked off the subagent's prompt cache). A subagent names its model ("Opus 5.5") in its small line and as a badge in its view, read from the first assistant entry of its transcript (task events carry none); shells have none.
- **Scheduled**, under the list: the next five enabled cron jobs (soonest first, groups included, as in the Study's Cron tab) with name, next run ("in 12 min", "Tomorrow 8:00 AM") and repeat / once. A job opens `#study/cron/<jobId>`, scrolled to and highlighted; **View all** opens the tab. Times refresh every minute; the list re-reads when a job fires or finishes, on reconnect, and at least every minute. Hidden when nothing is scheduled.

### A task's view

- A running task of the owner conversation has **Stop task** (SDK `stopTask`; the turn and session go on, the task ends Stopped) and, for a task the turn waits on, **Move to background** (SDK `backgroundTasks` for its tool call, the terminal's Ctrl+B: the call returns at once and the task reports back later). `POST /api/v1/sessions/<id>/tasks/<taskId>/stop|background`, gated like a message (CSRF, epoch, owner), only for a task the panel shows as running; answers `{done}`, false when the SDK did not take it (the view says so in one quiet line). The row changes when the daemon reports the new state. A group's tasks are read-only (`403 owner_dm_only`); everything else in the view is read-only.
- A subagent's transcript, in order: assistant text; each tool call folded to one line (`Read src/web/http.ts`, `Bash: npm test`) opening to input and output (4,000 characters each server-side; "Show more" within that); thinking as a folded "Thinking" row (8,000 characters), folded into the group between calls; empty or redacted thinking shows nothing; an image in output is an "Image output, not shown" chip (bytes never served). The subagent's prompt is not shown.
- Newest page first; "Load earlier" pages back. While the task runs the view polls every 2 s for appended lines, and reads once more after it ends. Shell and Monitor tasks show the end of their output (SDK `get_task_output`, last 8 KiB, escapes stripped).
- Only a task the panel shows can be opened (the set its send gate last published, after expiry, the owner rule and the capacity share). Tool input/output is secret-scrubbed like the logs.
- Pages never split an entry; an entry over 400 blocks shows the first 400 and says how many it left out. At most 2,000 items in memory; dropped ones reload ("Load earlier" / "Load newer").
- This view and the inline tool calls read the SDK's transcripts with Tomo's bounded reader, not `getSubagentMessages` / `getSessionMessages` (they parse the whole file per call). The format knowledge is in `src/web/sdk-transcript.ts`; a test runs the SDK's readers and Tomo's over the same files and requires agreement on tool calls, results, text, thinking, todo lists and web pages, so an SDK format change fails a test.
- A line the reader does not recognise (not JSON, no record type, no content, unknown or malformed block) is never dropped silently: "Some entries could not be read." (chat: "Some tool calls could not be read"), and one daemon warning per transcript file naming the view, the count and enumerated reasons. The main chat parses only lines that can hold a tool call or result.
- The tool input/output section and the Terminal view are adapted from AI Elements (Apache-2.0); the license ships as `dist/web-assets/THIRD_PARTY_LICENSES.txt`.

### Sub-sessions in the rail

- **Sub-sessions** (`task:<id>`) have their own group, under the owner conversation's tasks and above other conversations'. A row: the title, full width, and one unwrapped small line: id, then the plan step while open (the state is then the mark, plus words for a screen reader) or else the state in words (Done, Cancelled…), then last activity (`now` while working, else `11m`, `3h`, `2w`). Model in the tooltip; a cloud task keeps its cloud mark, another agent's task that agent's name.
- **Needs you** group, first in the rail above every conversation: tasks waiting for your answer, and finished tasks whose report asks you to do something. The row is turned around: the ask as text (three lines at most) under a small line with id, title, time. The list sends `ask` for a question (one line, 300 characters; absent for a paused task and from an older Tomo, where the row shows its state and the opened state line says why it paused). No buttons: open it to answer.
- **Groups' sub-sessions**: a task a group's own chat started (`group: {sessionId, title?}` on the task: the group's `WebSession.id` and its chat's name) is shown to you too, never to anyone else (a group's own tools see only that group's tasks). Each row names its group. One that asks you something joins **Needs you** and the topbar's count; the rest fold under **Sub-sessions in groups · N**, below your own, closed each time the rail opens, and are not counted as your running work (nor shown at Home). You can open, write to and mark Done one as your own: your words are the owner's for that task, its questions and report still go to the group that started it, and an answer you write in the rail takes back the question the group's chat was asked (or tells it the question no longer stands). Its pull requests show as links only.
- A finished Needs-you task stays listed, however old, until you write to it (that answers it; it returns if something is still yours) or mark it done: **Done** under the ask, telling Tomo, or `/s <id> done` in your DM. **Done** is exactly `/s <id> done <report>` (`POST /api/v1/subsessions/<id>/done`, body `{report}`, gated like writing): it names the report you were shown, so it never clears a newer one's ask.
- `GET /api/v1/subsessions` lists tasks your conversation owns and every group's (from the task table); an ended one stays 72 hours; archived ones never show. `GET /api/v1/subsessions?q=<words>` searches instead (the iOS app's Tasks search): every non-archived task you may see, however old, whose id, title, status, brief, current step, `ownerAction` (not a waiting task's question) or group name holds every word (any case), most recently active first, at most 50, with `searched: true` (an older Tomo ignores `q`).
- The rail shows ended tasks last active today (browser's day, by the later of last activity and end); older ones fold under **N earlier**, closed again each time the rail opens. An open or Needs-you task always shows.
- Clicking opens it as a chat in the rail. Header: id, title, model, a state line, its pull requests as one row of chips, and an ask as a paragraph with **Done** under it (a waiting task's question is left out there while the conversation ends with it).
  - State line ends with context use at the last turn's end (`Working · Context: 222k / 1M`; the count alone when the window is unknown), warn from four fifths.
  - **What it's doing**: the `task_plan` checklist: finished steps with a one-line result (newest three, the rest behind **Show earlier**), the current step and those ahead (open tasks only).
  - **Decisions and updates**, newest first: `task_update` entries, milestones (started, waiting for you, finished, reopened, cancelled with its reason, failed), and each compaction with sizes (`Compacted: 222k → 42k`), whether Tomo or the SDK did it; three before **Show all**. Then the latest `task_checkpoint` (three lines before **Show more**). No separate progress line: the current step is it, and Working with the shimmer is the harness's sign a turn runs.
  - **Running in the background**: its subagents and background commands (kind, model, state, time; ended ones stay a minute), each opening the task view read-only (no Stop, no "to background"). Only for a sub-session your conversation started; not in the rail list or topbar count.
  - Below: brief (and the words it started from), the conversation (your messages, its `task_reply` / `task_ask`), its report (after the newest two earlier ones, as **Earlier report #n**). Layout: until something is said it leads with progress; then the chat leads and progress folds into one line (`leadsWithChat`). A task finished when opened leads with its report above the brief and opens there; one finishing while you look keeps it where it arrives. After you write to a finished task the view keeps to its end.
- The box writes exactly as `/s <id> <text>` (`POST /api/v1/subsessions/<id>/messages`, body `{requestId, text}`, CSRF, epoch, owner); accepted only for a task your DM or a group owns that is not cancelled or failed; a retried `requestId` is not delivered twice. Done and this are the browser's only writes outside your DM.
- The rail and an open chat follow live (`subsessions` event, at most one per 250 ms, on any task-table change or turn start/end). **Tasks** goes back.

### Pull requests a task opened

- `pullRequests` on a task (list and detail; at most 10, oldest first). Row chips: the newest three and a count; the opened view shows all in one row, a chip's tooltip and name giving title and line counts (on touch the chip carries the title).
- GitHub PRs and GitLab MRs the sub-session (or its subagents) opened: read from its own shell calls, which must run `gh pr create` or `glab mr create` with the link in that call's output. A link elsewhere does not count; one the host says predates the command is dropped. Where another command in the call could have printed it (`gh pr create || gh pr view`), it shows only once the host says the signed-in account created it in that call. Not seen: creates inside a script, `eval`, `bash -c`, a backgrounded command, `--web`, agent CLI (`acp`) tasks. A cloud task's come from its `open_pr`.
- Fields: `url`, `provider`, `number`; once the host answers, `state` (`open`, `draft`, `merged`, `closed`), `ci` (`running`, `passed`, `failed`), `title`, `additions`, `deletions`.
- The daemon asks with your `gh` / `glab`, only for a host it has a login for; missing, signed out or refused, the link is all (an unsure one is not shown). It asks while a browser read the tasks in the last 2.5 minutes (every 30 s while checks run, else 90 s) or the task is at work (every 5 minutes); never once merged or closed; backing off after failures. Titles stay in memory for the web UI only: never on the record, in a prompt, or in `task_status`.

### Sidebar: context and plan usage

- Context uses the persisted `contextUsed` / `contextMax`, as the CLI does; estimates are labelled; a missing window is unavailable.
- **Compact context** (fold icon by the context window, owner only): after a confirm, `POST /api/v1/compact-request` (CSRF, epoch, owner) queues the automatic nudge's housekeeping event (`context-nudge`, name `compact`, delivery suppressed) noting the owner asked from the web; Tomo runs the lcm compact skill. Refused (409 `tasks_running`, button greyed) while the owner session has running non-ambient tasks; a second request while one is outstanding answers `already_requested`. "Requested…" until context clearly drops or ten minutes pass.
- **Plan usage** (under the context window): the subscription windows `/usage` prints (5-hour and 7-day with bar, percentage, time to reset; per-model under "By model"), read with the same reader (Claude Code's OAuth login).
  - Cached in the daemon 10 minutes (a failed read too), however many pages are open; refresh forces a read at most every 30 s. On 429 nothing asks (refresh included) for 10 minutes (never less than the cache), doubled per consecutive 429 up to 30, or `Retry-After` within that.
  - A visible tab asks again when its copy expires, and at once when the tab or window comes back after that; a hidden tab asks nothing. A new epoch (restart, account switch) drops the numbers and reads again.
  - 80% or more in warn. Failures are named (no login, expired login, network, timeout, endpoint error, unreadable); the last good numbers stay.
  - The SDK's live `rate_limit_event` shows at once ("5-hour limit almost reached · 91% · resets in 2h 00m" or "… reached") and re-reads the bars; nothing while usage is allowed.

### Link cards

`web/src/link-cards.tsx`; server `src/web/link-preview/`.

- Under a message: an Apple Music song (cover, title, artist, album, play for the 30-second preview), album or playlist; an Apple Maps or Google Maps place (name, address, small map with a pin); any other page (Open Graph picture, title, description, the link's own host, never the page's self-given name) only when it is the message's one link. At most three a message.
- A bare link a card stands for, alone on its line and ending it, is left out of the text ("Here it is: <link>" reads "Here it is"; a list item or quote it empties goes too). Inside a sentence ("<a> or <b>", "(<link>)"), with words of its own, or with CJK straight after it, it stays.
- A card has a copy-link button (hover, focus, always on touch) and is a real link. Its room is fixed by the link's kind (`src/web/link-kind.ts`) and what the text drops is known from the text, so nothing moves when it fills in; nothing to show gives a plain card of the same size with the full address (a failed request is asked again after 30 s, when the card shows again).
- The server fetches everything and serves pictures, sound and map tiles itself (`GET /api/v1/sessions/<id>/link-preview?url=…`, an API read answering `WebLinkPreview` or `null`; `/api/v1/link-assets/<id>`, `/api/v1/link-tiles/<z>/<x>/<y>`, same-origin `<img>` / `<audio>` reads like `media`): the browser never connects to the site. The site sees this machine's address and roughly when a card was first shown (User-Agent names Tomo, without version).
- Cache, in the web process until restart: page 24 h, failure 10 min, timeout or full queue 30 s, pictures and sounds 24 h, tiles 7 days, 48 MB budget. Maps are OpenStreetMap tiles (credited, toned to the palette; their policy asks for an identifying User-Agent and a 7-day cache).
- Shown in the owner's conversation and a group that is the owner's equal (`groupFullAccess`, or preset `owner`, as at the start); other groups' links are never fetched (anyone there can post one).
- Each fetch (`safe-fetch.ts`): http(s) on default ports, no credentials in the URL; every resolved address must be public (no loopback, private, link-local, metadata, CGNAT/Tailscale, IPv6 wrapping one, or a network this machine is on, so a home network's global IPv6 too), rechecked on each of at most four redirects, and the socket connects to the checked address. 6 s for the whole fetch (a stalled compressed body included), 512 KB of a page's head, pictures 3 MB and 4096 px a side (PNG, JPEG, GIF, WebP by bytes), sounds 4 MB (MPEG-4 or MP3).
- An app reads the same routes with its login: the preview JSON, then its asset paths.

## The Study

**The Study** (left sidebar, `#study/<page>`) is a view of the workspace, read-only except for the writes listed at the end. Every read uses chat's authentication and runs in the web process, never on the daemon thread.

### Pages

- **Todos**: the open items of the [todo store](todos.md) (`GET /api/v1/todos`), grouped by who moves next (you, the agent, someone else). Past-review items are marked due and listed first; each shows its next step, its `ref` (a link for a URL or `owner/repo#123`) and snoozes used. The summary shows the open count against `todos.maxOpen`; **Recently closed** unfolds the last 20 done-log entries. Shows what `/todo all` shows in your conversation (yours and every group's). Read-only: the web process never takes the store's lock or writes its files. An unreadable store is reported as unavailable, never empty.
- **Memory** (`web/src/study-memory.tsx`): **Core self** first (`web/src/study-persona.tsx`), then a search box (literal, journals left out, hits by section), then sections, each showing its first few and **All**:
  - **You** (the core's first lines, its lines against the 200-line budget, the owner's people card); **People** (aliases, local time or a wrong time zone, channels bound, never the handles); **Groups** (by chat title, folder under it); **Topics** and **Folders** (with description, or flagged as having none); **Journal** (latest days as chips, folder by month); **Other** (the old file tree, the archive).
  - A file opens at `#study/memory/<path>` (old links keep working) with crumbs, and its section beside it on a wide screen; Back restores the scroll. The reader shows the description, a people record's fields, the body without frontmatter, source tags (`[said]`, `[inferred]`, `[from:…]`) and dates as small labels.
  - Routes: `GET /api/v1/memory/tree`, `/file?path=` (also its category, description, and a people record's parsed card), `/search?q=`, `GET /api/v1/memory/overview` (`src/web/memory-view.ts`), `GET /api/v1/memory/folder?path=&cursor=` (a folder's own files with descriptions, README first then newest first, or by name newest date first when most are `YYYY-MM-DD…`; 100 a page; subfolders with counts).
  - Sections, first matching rule: you (`MEMORY.md`, and the `people/` record named `owner.name` or `owner.displayName`), groups (`groups/<folder>/…`, named by the title of the conversation saving there, `groupMemoryDir`), people (`people/*.md` with a `name`), journals (under any `journal/`), archive (under any `archive/`), topics (top-level files), folders (other top-level folders, described by `README.md`), other (a nameless people file, a file loose in `groups/`).
  - All through one `MemoryReader`: bounded scans (5,000 entries, 800 ms), descriptions from a file's first 8 KB, never `private/`, a link or a hard link.
  - **The memory loop**, public files only (`src/memory/public-marks.ts`, read-only from `tomo.db`): a strip (changes judged this week and those waiting, findings to handle, files changed today, files without a description, edits outside the tools, the last check; private files not counted, and it says so); **All findings** (`GET /api/v1/memory/checks`: per file, lens, status, time); row badges *Changed* (written in the last 7 days) and *Check N*. A file (`marks` on `/file`) tints lines changed in 7 days and lines a finding points at, each with a label (a change: when and by what kind of turn); a banner gives the findings' count, lenses, time and status. Never a finding's reason or evidence, or which group or task wrote: those stay in your private chat. A tint and a badge, never a coloured side bar.
- **Core self** (top of Memory): SOUL.md, AGENT.md, IDENTITY.md, CONTINUITY.md from the workspace root (`GET /api/v1/persona`, `src/web/persona-files.ts`: text, version, or why none: not created (the built-in default applies), a link, or over 256 KB). Opens at `#study/memory/~self~<name>` as Markdown.
  - **Edit** gives the whole file in a text box (⌘S / Ctrl+S saves, Esc cancels). **Save** is `PUT /api/v1/persona/<name>`, `{content, rev, confirm: true}` (`rev`: the version loaded, null for a file not created yet), behind the write gate.
  - The web process writes beside the file and renames over it, keeping its mode, never through a link, only if still the loaded version (`409 persona_changed`; the draft stays). Other names `404 persona_not_found`; over 256 KB `413 persona_too_large`.
  - A new SOUL, AGENT or IDENTITY changes the system prompt; live sessions rebuild at their next idle point (up to 2 hours waiting for background work), as the editor says. CONTINUITY.md is read at each free-time run, as its editor says.
- **Context**, for the conversation selected in the sidebar (owner DM or a group): persisted window usage and breakdown, the estimated sections of `tomo lcm stats`, rollup blocks as in `tomo lcm blocks`, compactions since the daemon started (not a complete audit). A missing window is unavailable, not zero.
  - One meter: percentage with its state in words ("Room to spare", "Filling up" from 80%, "Nearly full" from 95%; colour follows), split into `Messages` and what loads every turn (system prompt, tools, skills, memory), then the compact buffer and the free rest.
  - The breakdown lists only what occupies the window, largest first; tools the SDK reports `(deferred)` are listed apart as not loaded. When it does not measure the current reading (an estimate, or rows kept from the last full reading), the meter is one piece and the rows are labelled as that earlier reading with shares of its total.
  - Rollups are a timeline, newest first, titled by period, with how many events each summarises.
- **Model** (`#study/model`): the selected conversation's model (its `sessionModelOverrides` entry, else a group's policy `model`, else `config.model`), its effort and source (`sessionEffortOverrides`, `config.effort`, or unset: SDK default; the rule `sdkOptions` sends), and `/model`'s aliases (`GET /api/v1/models?session=<id>`).
  - The owner's conversation can switch (a row, or any id `/model` accepts, confirmed); it continues on the new model from the next message, history and SDK session kept.
  - `POST /api/v1/models`, `{sessionId, model, from, confirm: true}`, runs `/model`'s shared function in the daemon (name resolution, locked write of `sessionModelOverrides` to `config.json`, live-session restart). Unlike `/model` it refuses while a turn is in flight (`409 turn_in_flight`) rather than cut it, and when the model is no longer the one shown (`from`; `409 model_changed`). Unknown name `422 unknown_model`; failed write `503 persist_failed`; nothing saved on a refusal; choosing the current model changes nothing.
  - Groups are read-only here (`403 owner_dm_only`): use `/model` in the group or Study → Groups. Open pages re-read after a switch.
- **Cost** (`#study/cost[/<YYYY-MM-DD>]`): API list-price cost from the usage ledger via `GET /api/v1/cost` only; every figure is marked EST. (the SDK's estimate, never a bill).
  - Left: a ten-week heatmap (days before the ledger are blank and unpickable; `overcounted` days, before 2026-09-23 when a resumed session's first turn was charged its whole history, are dashed, flagged and never compared); At a glance (this week vs last, 30 days, median and busiest fair day); over 7 or 30 days: Who started it (You / Background / Scheduled / Tasks), By model, Scheduled jobs, Sub-sessions.
  - By model: cost and share, costliest first (past six, Show more); a row opens to the four categories, its turns and tokens (input, output, cache read, cache write). A two-model turn counts in both rows' turns. Cost naming no model (activity-log history, a resume with no baseline) is its own row, Model not recorded, so the list adds up (its turns count only turns naming no model; zero-cost turns get the row only when nothing else lists).
  - Groups (shown when one spent anything or has `budget.dailyUsd`): each group's cost over the period and today against its budget (its chat and the tasks it started; the optional `groups` field).
  - Sub-sessions: every task with its own turns plus the turns the owning session ran for it alone (its report, what it handed over), the category total on top; relay turns tied to no one task (a merged wake, older rows) count in the total and are said apart.
  - Cloud tasks (when any): their API-key cost, real money, in none of the other figures.
  - Right: the picked day (default today; the date goes in the hash with `replaceState`, so reload keeps it and Back leaves the Study): cost against a typical day, turns, cost by hour by category, By model, and the six costliest turns with trigger (group messages included), conversation, duration, tool calls.
  - A plan usage bar shows the newest 5-hour and 7-day sample from `limits.ndjson` (hidden without one). An empty ledger says nothing is recorded yet.
- **Cron**: names, schedules, target sessions, messages, next / last runs, status, read fresh from the scheduler's store file (path handed over by the daemon; read asynchronously, at most 4 MiB, `413 cron_store_too_large`; symlinks, FIFOs and non-regular files refused; parsed with the store's side-effect-free parser).
  - Pause, resume, delete after a confirmation naming the job. The change re-reads the same way, then goes through the store's guarded, locked load-modify-save (as `tomo cron`), only if the job still has the reviewed intent (name, schedule, message, session, enabled, one-shot): a run starting or ending does not invalidate it, an edit does (`409 cron_changed`). A running run is not stopped. Resuming a past one-shot runs it at the scheduler's next check; a recurring schedule with no future run is `422 unschedulable`.
  - **Edit** (pencil) and **New job** (top) share a form. Schedules: days and a time, an interval, a date and time (sent with the browser's offset: the instant picked), or a cron expression as typed; a cron job's zone is kept.
  - Edit: `PATCH /api/v1/cron/<id>`, `{revision, confirm: true, name?, message?, schedule?}` (an unchanged schedule is not sent; the reviewed revision is required, `409 cron_changed`). New: `POST /api/v1/cron`, `{confirm: true, name, message, schedule}`, always the owner's conversation, enabled. Both via `CronStore` (`update`, `add`) in one write transaction behind the write gate. A job's delivery session is never changed here.
  - No future run `422 unschedulable`; unreadable schedule `422 invalid_schedule`; a new schedule moves an enabled job's next run to its first from now (paused stays paused); an unwritable store `503 cron_unavailable`, nothing written.
- **MCP servers**: saved definitions (disabled included) with the state live SDK sessions report (connected, failed, needs sign-in…). Never probed; no connection or OAuth flow is started; no report means unknown.
  - A card: where it runs (a stdio command, or a remote server's host only: a path or query can carry a token); why it failed (the SDK's reason, one line of 240 characters at most, scrubbed of credential-shaped text, a URL's userinfo and query, and every configured `headers` / `env` value; "Executable not found" reads as the command not found); tools (name, description, read-only / destructive; 100 per server, from the first live session listing them); why an entry is not loaded (as `tomo doctor` says); the `${VAR}`s the daemon lacked. A plugin's server (`plugin:<plugin>:<server>`) is listed by its name with its plugin.
  - Entries added, changed or removed since the daemon started (a digest per entry, kept in the web process) are marked, with a note and **Restart Tomo** (`POST /api/v1/restart`, `{confirm: true}`: `tomo restart --reason`'s helper, the reason going to the owner's conversation; `409 session_busy` while the owner's turn runs).
  - **Sign in** for a server with an `oauth` block that needs it (`POST /api/v1/mcp/login`, `{server}`, `/mcp login`'s flow): the authorize page opens in a new tab (opened on the click, then pointed at the URL); the page looks again every 3 s for up to 5 minutes. It lands on Tomo's `127.0.0.1` listener; a browser on another device pastes the address it ended on (`POST /api/v1/mcp/login/complete`, `{redirect}`; never logged or echoed). A refusal is a fixed word (`no_oauth`, `unknown_server`, `no_headers`, `not_interactive`, `failed`), never the protocol's text. A server asking for sign-in without `oauth` says to add one.
  - **Add a server**: pasted JSON (an `mcpServers` block as Claude Desktop, Cursor or Claude Code write it, VS Code's `servers`, or one `"name": { … }`) or a name plus command line or URL (OAuth switch for a URL). `POST /api/v1/mcp/servers`, `{servers, confirm: true}`, any number at once; refused past 128 `mcpServers` entries or a 1 MiB config.json; request body capped at 128 KiB.
  - On/off (`enabled: false` or dropped; `PATCH /api/v1/mcp/servers/<name>`, `{enabled, rev, confirm: true}`); **Remove** (confirmed; `DELETE /api/v1/mcp/servers/<name>`, `{rev, confirm: true}`).
  - The daemon writes config.json under the config lock, re-reading inside, after a copy to `config.json.bak`; refuses an existing name (`mcp_exists`), an entry that would not load (`mcp_invalid`, with the config issue's reason), and an entry changed on disk (`mcp_changed`; `rev` is a keyed digest revealing nothing of the contents). Nothing loads until a restart, which the page offers.
- **Group permissions** (`#study/groups[/<session id>]`, `web/src/groups/`; also the top-bar shield while a group's chat is open): groups on the left (a menu on a phone) with their level and whether one is on the older settings, waits for a restart, or has an unused entry; beside them the level (Basic, This Mac, Same as me: presets `sandboxed` or `work`, `unsandboxed`, `owner`) and, for Basic, folders, MCP servers and the rest (under More: Tomo's own tools, changing files, shared memory and `MEMORY.md`).
  - Daily budget and model are on every level: spending, not access, saved without a question.
  - Two conflicting settings both say so, each with a way out; nothing saves until they fit. A wider level, readable private memory, an MCP server, localhost and `subsessions` are confirmed before sending, as is a move off the older settings (with what it changes). Unsaved changes survive switching group or page.
- **Group permissions API** (`WebGroupPolicies` in `src/web/protocol.ts`; meanings: [Permissions and privacy](permissions-and-privacy.md#group-policies-grouppolicies)).
  - `GET /api/v1/group-policies`: every group Tomo has a conversation with or `config.json` names, by browser session id, with its entry, its problems, whether it waits for a restart, and for an older-settings group the possible move.
  - `PATCH /api/v1/group-policies/<id>`, `{rev, entry, accepted, confirm: true}` replaces one entry; `POST /api/v1/group-policies/<id>/move`, `{rev, move, confirm: true}` moves a group into `groupPolicies` in one write. Both behind the write gate (session cookie, exact Origin, CSRF, current epoch); no group, tool or subagent can reach them. Written under the config lock after a copy to `config.json.bak`, the rest of the file untouched.
  - Refusals are `ok: false`: `changed` (no longer `rev`: another tab, a hand edit, an Always allow; nothing merged), `invalid` (every problem of the start's check against the real disk: `code`, `settings`, `path`), `confirm` (what the save opens that `accepted` does not name), `older` (move first), `unreadable`, `config_unreadable`, `config_too_large`, `not_found`, `persist_failed`. Always-allow records stay while their folder is listed; the page never sends them.
- **Machine** (`#study/machine`; macOS and Linux): `GET /api/v1/machine` (`WebMachine`, collected by `src/machine/`).
  - CPU as a share of the whole machine (figures add up; per-core on hover), load, uptime; memory in use, pressure, swap; the system disk and every disk holding `~/.tomo`, the workspace or `backup.dir`; the busiest processes by CPU or memory.
  - Tomo's processes are marked by their place in the tree (Tomo, its web process, Claude, Codex, the messaging bridge, their children) and name the conversation or task they serve. Only names, never paths or command lines; nothing can be acted on. What a machine does not give reads "Not available".
  - Polled every 5 s while the tab is visible; only then are processes, swap and disks read (viewers share a reading; 3 s limit each). One light reading a minute (CPU, memory) is taken regardless, for the hour's curves, in memory until the web process restarts.
  - Not recognised: a process that outlived its starter, and which task an ACP process runs.
- **Skills** (`#study/skills`): the owner conversation's live session's skills (the SDK's list, Claude Code built-ins left out) with descriptions; bundled ones (`tomo-…`) marked Built in, a plugin's (`plugin:skill`) naming its plugin. `GET /api/v1/skills`: 200 skills, 500 characters of description, text only.
  - With no live session (or no answer within a second; the page says which) it lists the workspace's `.claude/skills/` from each `SKILL.md`'s front matter (real folders and single-link files only, never through a link, first 16 KiB) and says so; plugin skills appear once a conversation runs. An unreadable folder is said, never shown empty.
  - It ends with how to add one: a folder with a `SKILL.md` in the skills folder (`~/.tomo/workspace/.claude/skills/` by default), or ask Tomo; picked up on the next message.
- **Config**: this browser's language, the voice language, **Settings**, then the saved `config.json` (read-only).
  - Settings (`GET /api/v1/settings`, `PATCH /api/v1/settings/<key>` `{value, from, confirm: true}`; `src/settings/web-settings.ts`), each saved as changed: `proactiveDelivery` and `notifyOwnerOnSuppressedErrors` apply at once; `model` (any name `/model` takes, stored as its full id), `effort`, `locale`, `showThinking`, `steering`, `continuity` and `city` apply after a restart, so they are confirmed, marked until then, and **Restart Tomo** is offered.
  - Written under the config lock, other keys kept as on disk, backed up to `config.json.bak`, atomically; a key set to its default is removed. Refusals `ok: false`: `changed` (the row then shows what is saved), `invalid`, `env_override` (the row names the variable, read-only), `persist_failed`.
  - Never offered: credentials, the owner, channel allowlists, paths, sandbox settings, `web.*`. Group permissions and MCP servers have their own pages.

### Writes

The Study's only writes: Settings, the voice language, the persona files, the cron actions (pause, resume, delete, edit, add), the model switch, group permissions (save, move), the MCP reconnect, sign-in and server edits (add, on/off, remove), and the restart. Each needs the exact Origin, the session cookie, the CSRF header, a JSON body with `confirm: true`, and the epoch the page loaded under (`409 epoch_changed` after a restart). A definite CSRF rejection is retried once with a refreshed token; nothing else is retried.

### Privacy and limits

- `memory/private/` is never listed, read or searched, not even for the owner: the agent's private-memory fence (`landsInPrivate`: lexical, real-path, case-folded); a private path reads as not found; `MEMORY.md` lines linking into `private/` are withheld, as in group prompts.
- Config strings show only on an allowlist of non-sensitive paths (`SHOWN_STRING_PATHS` in `src/web/config-view.ts`: models, modes, channel / chat / session ids, time zone, paths, tool names, MCP `type`), and not if the value looks like a credential. A wildcard path (`sessionModelOverrides.*`, `identities.*.channels.*`, `plugins.*`…) shows keys, but a value only when it passes that path's check (a model id of at most 64 characters, a chat id, a lowercase channel name, a file path…); without a check never; a credential-like key shows `•••`. Every other string, including fields added later, is `•••` with its length. Numbers and booleans show unless a path segment names a credential or they are an opaque MCP value (anything but `type`, `enabled`, `disabled`, `timeout`, `alwaysLoad`).
- Bounds: Markdown files 256 KiB; the tree 1,000 entries, eight levels and a time budget; search 100 hits, 4 MiB and a time budget. Symlinks, hard links, special files rejected.
- Context analysis reads at most 16 MiB of SDK transcript one line at a time (256 KiB a line, 20,000 lines) and returns at most 100 sections and 100 rollups (8,000-character previews); a larger transcript keeps its persisted reading.
- One workspace / context inspection at a time across clients (`429 inspection_busy`, retried by the page); chat stays available. At most eight other API requests at once (`429 request_limit`); the bundle's own files count apart and past eight wait (up to 256) rather than being refused (a refused script is never asked for again). MCP status covers at most 32 live sessions, one-second timeout.

## Home

**Home** (left sidebar, `#home`): Tomo's small low-poly 3D room, designed by Tomo as data (`src/home/scene.ts`), showing what Tomo is doing.

- It takes the whole main area. At phone width it fills the width and the height between header and caption; on a tall view the camera looks down more steeply so the room fills it. The default framing keeps air at the sides (more on a tall view), so a wall never touches the edge.
- Backdrop follows the theme: dark shows the scene's `backdrop`; light a warm dusk fading into the paper (the canvas is clear over it; a picture Tomo asks for is drawn on that dusk). The room's light, lamps and night ignore the theme.
- Drag, swipe sideways, or arrow keys (with focus) turn it within limits; double-click or Home resets the angle. Vertical swipes scroll the page (`touch-action: pan-y`).
- The header's conversation button opens the conversation beside the room. From 1024 px a swap button in its header makes the conversation the middle column (as on the Conversation page) and the room a right column (`clamp(280px, 28vw, 420px)`, canvas re-fitted and reframed); the columns glide (Motion, 240 ms, by transform; instant with reduced motion). Remembered in `localStorage` (`tomo-home-chat-main`); the button shows only while the conversation is open. Narrower, the conversation is a sheet over the room, no swap; the stored choice waits.
- The caption under the room, from `HomeStatus` alone: "Working on your message · 2 helpers", "Running a scheduled job", "Idle for 20 min", "… · retrying", "Compacting context", weather last when reported ("12°C, raining"). A note says when the starter room shows, and when Tomo's latest scene has problems (the last good room shows; problems listed under the note).
- Data: `GET /api/v1/home` (`WebHome`) on open, on a `home` event, after every reconnect, and at least once a minute while shown in a visible tab (every read counts as someone looking); `home-status` events apply live, the newer by `status.at` winning so a crossing GET and event never go backwards. Status times move onto the browser's clock via `status.at`, as Plan usage does. Without `status.sky`, day / night and the window's sky follow the viewer's clock (dawn 6–7, day 7–18, dusk 18–19), clear.
- A `home-look` **while the Home page is showing**: the page renders one frame, scales it until the PNG fits `HOME_SNAPSHOT_MAX_BYTES`, and posts it to `POST /api/v1/home/snapshot` (`homeSnapshotSchema`; CSRF, epoch, owner). Nothing is uploaded unasked; a look while another page shows is not answered.

The drawing:

- three.js is its own chunk (`web/src/home/room-view.tsx`, `web/src/home/three/`), loaded only when Home opens. Without WebGL or that chunk, the room area says so and the caption still works.
- Conditions, reactions, sign text, seating and sky are pure functions (`web/src/home/evaluate.ts`, `layout.ts`, `caption.ts`, `sky.ts`) with unit tests; three.js only draws their results.
- One unit geometry per shape and one material per colour; a `smooth` sphere, cylinder or cone shares one per level of detail (16–32 sides round a sphere, 24–48 round a cylinder, by size in the room); a `rounded-box` or `capsule` one per proportions and level, scaled uniformly so round edges stay circular (`edgeRadius` in `src/home/geometry.ts`, `web/src/home/three/soft-box.ts`). Parts that glow or change colour get their own.
- Placement follows PLACEMENT in `src/home/scene.ts`, as the checker and floor plan do: `at` is the base centre; `turn` goes around x, then y, then z; `size` sizes only a shape, picture, sign or window; `scale` multiplies a part and its contents uniformly (not what rests on it). Kinds expand into instances. `on` places an object in the other's turned frame at its top centre (a shape's own height; a group or kind instance: the top centre of its bounding box), moving with it; a missing or looping `on` leaves it standing in the room.
- Signs are canvas textures redrawn only when their text changes; empty text is not drawn. Pictures load as images only (SVG too), at most 1024 px. A window's sky is a canvas (phase gradient, sun or moon by `progress`, stars, clouds, rain, snow, fog, the odd lightning); night and heavy weather also dim and cool the scene's light a little.
- Reaction defaults (`REACTION_DEFAULTS` in scene.ts, mirrored in `web/src/home/contract.ts`, pinned by a test): `bob` 0.06 m at 1.2/s (max 1 m), `spin` 0.25 turns/s, `swing` 12° at 1/s, `pulse` 8% at 1/s (max 50%); `speed` is cycles per second. Of several holding reactions of one kind the first wins; any `show` makes a part visible only while one holds; a holding `hide` wins.
- Visitors keep their seat for their subagent's life; newcomers and those waiting take the lowest free seat; up to eight wait in a row at `overflow`. The pet is drawn when the scene has one and the status reports a mood.
- Characters walk between spots; reactions fade and ease. Under `prefers-reduced-motion` nothing moves: states apply at once.
- Renders only while something changes or moves (ambient motion at 30 fps), never in a hidden tab or another page; pixel ratio capped at 2; a fixed pool of two glow lights (no shader recompiles); caps on nodes built and sign pixels; everything disposed, WebGL context included, when the page closes.

## Screen

**Screen** (monitor button next to Tasks; only with the owner conversation selected, on macOS): a read-only live view of the Mac's main display in a floating, non-modal window. Nothing in it sends input to the Mac.

- Opens bottom right, about 480 px wide, 16:10, clear of the composer. Drag the title bar to move (it stays where let go, no glide), the corner to resize; position and size are remembered per browser and pulled back inside the window on restore. Double-click (or the button) for full screen. Esc (with focus), the top-bar button or × closes it and stops the stream. A bottom sheet at phone width.
- The web process runs a JXA helper (`osascript -l JavaScript`, part of macOS: no compiler or Xcode) once per frame. It reads its own login session (`CGSessionCopyCurrentDictionary`) and only if on the console, logged in and unlocked captures the main display (`CGDisplayCreateImage`), scales it to a 1600 px longest edge and encodes JPEG at 0.6, in memory, to stdout. No frame is written to a file or crosses the daemon IPC. Killed after 5 s.
- Frames go to the browser as SSE read with `fetch` (`GET /api/v1/screen?fps=…&epoch=…`), base64 JPEG shown through a `data:` URL (allowed by the CSP), with every API's cookie, header and same-origin checks, the current epoch, `no-store`.
- One capture loop for every viewer, at the fastest requested rate (0.5, 1 or 2 fps), one capture in flight, only while a stream is open. The page closes its stream when the view is left, paused, or the tab hidden, so with no viewer nothing is captured. A frame is skipped for a browser that has not drained the last. At most 4 streams.
- Fails closed: a locked screen, a session off the console, or an unknown lock state (helper failure, timeout, missing fields) is reported, not captured ("Can't confirm the screen is unlocked"); a failed capture is reported unavailable. The last picture stays greyed and labelled with its age, never shown as live. A capture returning after the last viewer left is discarded. Without Screen Recording permission macOS returns only the wallpaper; undetectable cheaply, so the page says how to recognise it.

### Theme and title

The colour theme (system / light / dark) is at the bottom of the left sidebar (at the drawer's end on a phone). The browser's `theme-color` (tab strip, phone status bar) follows the chosen theme; the tab title names Home, the Study page or the group being read.

## Home: the server side

The page and renderer are above; rules for the code: `src/home/AGENTS.md`.

- **The scene is data.** Tomo writes `<workspace>/home/scene.json` with its file tools and pictures into `<workspace>/home/assets/`. Format: `src/home/scene.ts` (zod schema, closed CONDITIONS / REACTIONS lists, limits); nothing in it runs.
  - The daemon checks it whole (`src/home/check.ts`: references, kind cycles, duplicate ids, exactly one of shape / kind / picture / sign / window, expanded part count and depth, parts far outside the room, characters' kinds and spots, pictures present in `assets/`).
  - It keeps the **last good** scene (`~/.tomo/data/home/last-good.json`, so a restart with a broken file still shows a room) and falls back to the starter (`src/home/starter.ts`) when there never was one. A broken write serves the last good scene plus `problems`. The starter is written to `home/scene.json` on first start, never over a file.
  - Changes: `fs.watch` on the workspace, `home/` and `home/assets/` (200 ms debounce), 5 s stat poll as fallback; a missing, deleted or replaced folder is handled.
- **Files are confined.** `home` and `home/assets` must be real directories exactly there (by real path; a symlinked folder reads as missing); every file ordinary and single-link, opened with `O_NOFOLLOW` and re-checked; the scene at most 256 KiB (`MAX_SCENE_BYTES`). A JSON syntax error is reported by line and column only, never quoting the file.
- `GET /api/v1/home` → `WebHome` `{ scene, revision, starter, problems?, status }` (RPC `home`; the web process re-validates the scene). `revision` covers the served scene, its problems and every asset file (name, size, mtime, inode). `starter`: the served scene is the starter (fallback, or a file still identical to it).
- `GET /api/v1/home/assets/<name>`: cookie, same-origin image fetch only (`Sec-Fetch-Dest: image` or `empty`); the name matches `ASSET_NAME`; an ordinary single-link file of at most 512 KiB in the real `home/assets`, its bytes the type its extension says (PNG, JPEG, WebP by signature; SVG by its first element). `no-store`, `nosniff`, its content type; an SVG also `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`. Every refusal is the same 404; nothing under `memory/private` is reachable.
- `POST /api/v1/home/snapshot` (`{ requestId?, revision, png }`): exact Origin, cookie, CSRF, current epoch (`409 epoch_changed`), a configured owner (`409 owner_setup_required`). The only route allowed past `MAX_BODY_BYTES` (to the schema's base64 bound plus 1 KiB; beyond, `413`). PNG signature, IHDR and size (`HOME_SNAPSHOT_MAX_BYTES`, sides ≤ 8192) are checked in the web process and again in the daemon (RPC `home-snapshot`), which keeps the latest picture in memory for the `home_check` call with that `requestId`.
- Events: `home { revision }` on a revision change; `home-status { status }` on a status change (at most 4 a second, the last always delivered; sky progress moves in hundredths); `home-look { requestId }` when Tomo asks to see.
- **Status** (`HomeStatus`, `src/home/status-reducer.ts`), from the watch bus: turns (the owner's wins for `by`), the kind of tool in use, subagents and background tasks (ambient excluded), the owner's sub-sessions at work (visitors of type `subsession`, title only), cron, compaction (the SDK's, or `tomo lcm compact`), trouble (retry, rate limit, API error, each with its own end), `idleSince`, the next enabled job, the pet's mood, `sky`. A subagent's `task` text only for sessions the Tasks panel would show (any group; the owner-conversation DM).
- **Sky.** With `city`, weather from `https://wttr.in/<city>?format=j1` (only the city sent): one request at a time, 5 s timeout, 512 KiB cap, cached 30 minutes (a failure 5), only while someone looks (a page read `/home`, or `home_check` looked, within two hours). Dawn, day, dusk and night come from the area's latitude and longitude (NOAA solar position; twilight −6° to +6°), not the answer's local-time strings, so no time zone is assumed. No city or no usable answer: no `sky`.
- **Tomo's tool** `home_check` (tomo-internal, the owner's DM only, refused while a summoned group steers the turn) checks the live scene or a draft `.json` directly in `home/`: problems, warnings and a text floor plan (`src/home/floor-plan.ts`); `brief: true` gives only problems, warnings and whether the home shows the scene. For the live scene it asks an open Home page for a picture (`home-look`), waiting up to 6 s. A showing page re-reads `/home` every 60 s at least, so a read in the last 90 s means "a browser has the home open"; with none (or no web UI) it answers at once with no picture and sends no `home-look`. A page that does not answer in time also means no picture.
- **Group turns cannot change the home**: the file tools may read `home/` but not write it, and the sandboxed shell is denied writes under it (`src/home/AGENTS.md`).

### Home in an app

An app with its own connection (the iOS app, over its built-in Tailscale) draws the room with the same renderer in a web view with no network.

- `npm run build` also makes `dist/web-assets/home-page.html` (`web/vite.embed.config.ts`, entry `web/src/home/embed/`): one file, scripts and styles inline, a `<meta>` CSP allowing its own scripts (by hash), inline styles and `data:` pictures only. No `eval` (`embed/no-eval.ts`), no request, no link.
- `GET /api/v1/home/page` serves it to a logged-in client with every read's checks. Bootstrap `capabilities.homePage` is the SHA-256 of its bytes (the app's cache version and check); absent (older Tomo, or no page built), the app shows no way to the room.
- The app reads `/home`, its pictures and the `home` / `home-status` events and hands them in. Both sides check every message; the page's side is `embed/protocol.ts` (zod, strict, `v: 1`). App → page, `window.tomoHome.receive(message)`: `room`, `status`, `picture`, `display` (theme, locale, insets, paused, reduced motion, frame cap, readings), `reset-view`. Page → app, the `tomoHome` handler: `ready`, `need` (a picture by name), `drawn`, `view`, `failed`, `refused`, `stats`. A new kind or field needs a new `v` or a page that still works for the old app.
- The page draws the room only (names, status, controls are the app's), to its edges; `insets` is where the app's controls lie, and the camera frames inside them.
- A kept status handed on after a reload carries `heardAgoMs`, so "idle 20 min" stays true. Paused, the page still redraws once when its size or display changes.
- `home_check` gets pictures only from a browser: the app's `GET /home` counts as having the home open, but no app answers `home-look` yet.

## The Shelf

What Tomo made for the owner to keep (a document, deck, report, small web app), one file each, directly in `<workspace>/shelf/` (`src/shelf/files.ts`).

- No manifest, tool or publish step: the owner's DM prompt (`SHELF_NOTE`, `src/workspace/index.ts`) and a sub-session's prompt tell the agent about the folder; it writes with its file tools. The name is the identity (writing it again updates in place); the extension the kind; the title an HTML `<title>` or Markdown's first `# ` heading, else the name.
- One level of folders: a real directory directly in `shelf/` is a Shelf folder (sorted with `mkdir` / `mv`). Deeper levels, dot files and folders, a linked folder and an unreadable one are not shown. Read-only in the UI: removing or renaming is asked of Tomo.
- Groups: `shelf/` is a permanent deny of the shared group policy (`src/agent/group-fs-policy.ts`), reads and writes, file tools and shell; an `unsandboxed` group keeps full trust.

### Routes

- `GET /api/v1/shelf` → `{ items: [{ name, kind, title, size, updatedAt }], folders: [{ name, count, updatedAt?, items }] }`. Top files newest first (500 at most); folders by newest file (empty ones last, no `updatedAt`), 200 at most, each with its files (500 at most, `folder` set; `count` counts all). A client predating `folders` sees the top only.
  - Read asynchronously by the web process (no daemon RPC), within budgets: 10,000 directory entries looked at, 2,000 items listed (titles read). A cut sets `truncated: true` (absent otherwise) and the page says there is more. Once the entry budget is spent no further folder is read (never an empty shell). A folder listed short of its `count`, or not read to the end, has its own `truncated: true`; card and header show `count`.
  - A folder is kept only if its real path and inode are unchanged after its files were read.
  - No folder yet: an empty list. Present but unreadable (a symlink, a file, no permission): 503 `shelf_unreadable`, never empty. Unservable items (a link, a hard link, a name outside `SHELF_NAME`) are left out.
- `GET /api/v1/shelf/file?name=<path>` → the bytes. The path is `<name>` or `<folder>/<name>` only (`parseShelfPath`: each part one `SHELF_NAME` component: no `..`, dot, empty part, absolute path, backslash or control character; decoded once). The download is named for the file alone.
  - To a fetch (cookie + `x-tomo-request`): always a download: `application/octet-stream`, `Content-Disposition: attachment` (UTF-8 `filename*`), `nosniff`, `sandbox` CSP, `no-store`.
  - To the page's own iframe (`Sec-Fetch-Dest: iframe`, `Sec-Fetch-Site: same-origin`, `Sec-Fetch-Mode: navigate`; the one route exempt from `x-tomo-request`, which a navigation cannot send), `.html` / `.htm` only: `text/html` with `shelfPageCsp` (`src/web/api/shelf.ts`): `sandbox allow-scripts allow-forms allow-modals` (never `allow-same-origin`, no pop-ups), `default-src 'none'`, inline scripts and styles only, `data:` / `blob:` pictures and media, `connect-src 'none'`, `form-action 'none'`, `base-uri 'none'`, `frame-ancestors <the app's own origin>`.
  - The iframe carries the same sandbox attribute, so either layer alone keeps the page in an opaque origin: no cookie, API, network, storage or access to the app. Navigating itself to another shelf URL is cross-site and refused; navigating off this origin (carrying data in the URL) is blocked by the app's `frame-src 'self'`, which governs every navigation of the iframe. The app keeps `frame-ancestors 'none'`.
  - **Without Fetch Metadata** (no `Sec-Fetch-Dest`; Safari sends it since 16.4) nothing is relaxed: the iframe's request lacks `x-tomo-request` and is refused, so the frame is blank and the item can still be downloaded.
- Files are read like home assets: the name matched against a closed pattern before joining; `shelf` a real directory exactly there; a folder a real directory in it (by `realpath`, never a link); an ordinary single-link file opened with `O_NOFOLLOW` and re-checked; at most 50 MB. Every refusal is the same 404.
- `GET /api/v1/shelf/pdf?name=<path>[&viewer=webkit]` → a PDF for the browser's viewer in the pane's iframe; only a `.pdf` name whose bytes start `%PDF-` (an HTML file named `.pdf` is the same 404; it stays a download on `/shelf/file`).
  - To the page's iframe (same Fetch Metadata): `application/pdf`, `nosniff`, `Content-Disposition: inline`, `no-store`, `shelfPdfCsp`: `sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors <the app's own origin>`.
  - Chrome's viewer (a `chrome-extension://` frame) and Firefox's pdf.js show a sandboxed PDF; Safari's shows nothing, so in Safari (`navigator.vendor`) the page asks `viewer=webkit`, which drops only `sandbox`: the PDF is then in the app's origin. Safe because it is never a page: `application/pdf` with `nosniff` goes to the viewer or downloads, never renders as HTML even when the file is HTML after its header (`shelf-sandbox.e2e.ts` in Chromium: it shows the content type holds, not what a viewer does).
  - To a fetch (cookie, `x-tomo-request`): only `204` or the 404, asked before framing. Anything else (a top-level visit) is refused.
  - The app's CSP is unchanged: `frame-src 'self'` admits the frame; `object-src` stays `'none'` (no `<object>`).
  - What a PDF can do: Chrome's and Firefox's viewers run its scripts in their own sandboxes (an `app.alert` shows a dialog); Safari's ran none in our check; a `javascript:` link does nothing; an ordinary link opens in the whole tab in Chrome (Back returns). In Safari a link navigating its frame to a shelf page gets that page with only its CSP sandbox (this frame has no sandbox attribute).
- `GET /api/v1/shelf/video?name=<path>` → a video (`.mp4`, `.m4v`, `.mov`, `.webm`) for the page's `<video>`, in ranges: Safari plays nothing, and no browser seeks, without them. The same name and file checks as `/shelf/file`; any refusal, and any other extension, is the same 404.
  - To the page's `<video>` (`Sec-Fetch-Dest: video`, `Sec-Fetch-Site: same-origin`; exempt from `x-tomo-request`, which a media element cannot send) or an ordinary API read: the type its extension names (`video/mp4`, `video/quicktime`, `video/webm`), `nosniff`, `Content-Disposition: inline`, `sandbox` CSP, `no-store`, `Accept-Ranges: bytes`. A top-level visit, a frame or an image read is refused like any API read without the header.
  - One `Range: bytes=a-b`, `a-` or `-n`: `206` with `Content-Range` (an end past the file is cut to it); a start at or past the end: `416` with `Content-Range: bytes */<size>`; no header, or anything but one byte range: `200`, the whole file (`src/web/api/byte-range.ts`, shared with link-card sounds).
  - Streamed from the open file, never read whole; counted with the downloads, not the eight API requests. The app's CSP already has `media-src 'self'`.

### The page

- `#shelf`, `#shelf/<name>`, a folder `#shelf/<folder>/`, an item in it `#shelf/<folder>/<name>` (each part encoded separately); a lazy chunk. Read on open and when the tab returns to the front; no live event.
- Under All, folders first (name, count, newest file's time); one opens at its own address (pushed: Back or its back button returns), with the same chips; a reload stays in it.
- Chips by kind (`web/src/shelf/groups.ts`): All, Apps (`.html`), Docs (Markdown, text, PDF, Word), Slides (PowerPoint, Keynote), Other (pictures, spreadsheets, anything else). By kind only (an `.html` deck is an app); a chip only for a category with items; none when fewer than two would show. Then "This week" (since Monday 00:00 in the browser's zone, always Monday whatever the locale, or dated in the future) and "Earlier", newest first. The iOS app keeps the same rules.
- Narrower than `SHELF_SPLIT_PX` (1100 px of content): a grid of cards (icon, title, kind, update time). A page fills the view in the sandboxed iframe; Markdown, text and PDF open as chat file cards do (`useFileOpener` in `message-body.tsx`); a picture in the Lightbox (`blob:` URL); a video in that overlay, in the browser's own player from `/api/v1/shelf/video`; Word, PowerPoint, Excel download. Opening a page, note, text or picture by click pushes `#shelf/<name>`; Back, a swipe, or closing returns to the list.
- From `SHELF_SPLIT_PX`: the list left, the addressed item right (`ShelfPane`). The first pick pushes the address, a change of pick replaces it, so Back returns to the list. A page runs in the doubly sandboxed iframe; Markdown and text are read into the pane; a picture from a `blob:` URL; a PDF in an iframe of `/api/v1/shelf/pdf` with New tab (`blob:`), Download and Full screen. Not framed on touch (`pointer: coarse`: iPadOS Safari draws only a framed PDF's first page, Chrome on Android has no viewer) or with `navigator.pdfViewerEnabled` false: the pane offers the new tab. A non-PDF named `.pdf` gets the no-preview card. A video plays in the pane in the browser's own player (`web/src/video-player.tsx`: `controls`, `playsinline`, `preload="metadata"`) from `/api/v1/shelf/video`, beside Full screen and Download; one the browser cannot show (its `error` event, such as a codec it lacks; or no picture once its metadata is read) gets the no-preview card with its download, never a black box (the narrow overlay says the same). Other kinds offer their download.
- Full screen covers the window with the pane; Escape leaves, except while focus is inside the PDF viewer (its keys are its own), where the Exit button does.

## Credential card

With `credentialBroker.enabled`, a `request_credential` on a turn that came in on the web UI is asked here (`src/credentials/`; iMessage and Telegram turns are asked in that private chat). The server copies the Home snapshot route's pattern.

- **Event** `credential-request { request: { id, name, purpose, expiresAt } | null }`, REPLACE: opened, or (null) answered, refused or expired. Bootstrap and the SSE snapshot carry the same `credentialRequest`, so the card survives a reload. Never a value.
- **`POST /api/v1/credentials/<id>`**, `{ value }` (1 to 8192 characters) or `{ cancel: true }` (`credentialSubmitSchema`, strict). The write gate: exact Origin, cookie, CSRF, current epoch (`409 epoch_changed`), owner (`409 owner_setup_required`). RPC `credential-submit` → `broker.fulfill(id, …)`. Answers `200 { status: "stored" | "cancelled" }`, `409 credential_unknown` (wrong id, or over), `410 credential_expired`, `400 invalid_value` (request stays open; needs printable ASCII, 4 to 8192 characters), `400 invalid_credential` (malformed body), `503` (broker state or keychain unavailable). Error bodies are fixed codes; nothing echoes the body.
- **Never `/messages`**: that route journals to `requests.jsonl` and draws a bubble. The value never reaches a transcript, event, log line or message view.
- **The page** (`web/src/credential-card.tsx`): above the composer, the name, the purpose (labelled unverified), a countdown, a `type=password` field with `autocomplete=off`, Store and Refuse. The value is read from the field (not React state), the field is cleared before the request leaves, and the card goes when the daemon withdraws the request.
- While it is open, the owner's iMessage and Telegram messages are dropped (one may be the value) and the owner is told; the web chat carries on.

## Permission card

A sandboxed group's `request_permission` (`src/permissions/broker.ts`) shows above the composer, one card per open request, alongside the full message in the owner's private chat and the one line in the group (naming only the kind of request; the owner answers any of them). A request with `action` (`{ tool, summary }`) is a held tool call: the card shows tool and summary, the folded detail is the full call, and there is no Always allow (the route takes `always` as once).

- **Event** `permission-requests { requests: [{ id, code, group, path, access, reason, command?, expiresAt }] }`, REPLACE (empty: none). Bootstrap and the SSE snapshot carry the same `permissionRequests`. `path` is the harness-resolved real path; `reason` is the agent's, labelled so; `command` is the turn's last sandboxed call, folded by default.
- **`POST /api/v1/permissions/<id>`**, `{ decision: "once" | "always" | "deny" }` (`permissionDecisionSchema`, strict), the credential route's gate. RPC `permission-decide` → `broker.decide(id, …, "web")`. `200 { status: "allowed_once" | "allowed_always" | "denied" }`, `409 permission_unknown`, `410 permission_closed`, `503 permission_config_unwritable` (Always allow not saved; request stays open), `400 invalid_decision`. An Always allow returns its `grantId`.
- **`POST /api/v1/permissions/revoke`**, `{ grantId }` (`G-XXXXXX`; `permissionRevokeSchema`, strict), same gate. RPC `permission-revoke` → `broker.revokeGrant(…, "web")`: removes the grant's path and record from the group's `groupSandbox` entry (config and live policy) and logs it. `200 { status: "revoked" }`, `404 grant_unknown`, `503 permission_config_unwritable`, `400 invalid_revoke`. No page uses it yet.
- **The page** (`web/src/permission-card.tsx`): group, Read / Write, path, reason, folded trigger, countdown, Allow once / Always allow / Deny (no second confirmation), and a line saying Allow once covers file reads and writes while shell access needs Always allow. After Always allow a notice keeps the grant ID on screen (copyable) until closed.

## Language

English and Simplified Chinese (简体中文), chosen in order: the pick under **Language** at the top of the Study's **Config** tab (per browser; **Default** forgets it), config `locale` (`TOMO_LOCALE`), the browser's language, else English. Traditional Chinese browsers get English. Dates, times and numbers follow the browser's regional format when it speaks the UI language (en-GB keeps day-month dates), else the UI language's own. What Tomo writes is shown as written.

## Phones

- Form fields render at 16px on touch devices (iOS Safari zooms, and stays zoomed, on a smaller focused field).
- The app is as tall as the visual viewport (`web/src/keyboard-viewport.ts`): with the keyboard open the header and Tasks rail stay put and only the chat above the composer gives way; fixed layers (Tasks overlay, Home chat panel, Screen window) end at the keyboard too. During IME composition the scroll reset waits for `compositionend`; a pinch-zoomed page is left alone.
- The header is one 45px bar on every screen: wordmark and where you are (Conversation, Home, The Study, or the group); on a phone the mark stands alone ("tomo." is for screen readers). Its toggles are 36px on touch with a 44px tap target. Safe-area insets are respected (`viewport-fit=cover`).
- The sidebar (destinations, conversation picker, context window, Plan usage, theme switch) is a drawer behind the top-left menu button. It is a modal layer like the Tasks overlay (page inert, focus kept, Escape or backdrop closes, choosing a destination or conversation closes it); it and Tasks are never open together. Its theme switch and small icon buttons are at least 36px.
- While not connected the header says so in words, not only by the dot (on a phone, a small label under the bar).
- At the end of the conversation the view stays at the end as a picture takes its real height, so a just-sent image is not cut off.

## Reconnection and limits

### The event stream

- A client that has seen `capabilities.streamBootstrap` and holds a valid cookie can reconnect with `GET /api/v1/events?bootstrap=1` (optional `cursor`). The first SSE event is `bootstrap`: the bootstrap fields plus the snapshot's `resync` flag at one cursor; replay and live updates follow. Heartbeats every 5 s. A just-logged-in client can ask the same cadence with `heartbeat=fast` and keep the plain snapshot. Ordinary streams keep their initial `snapshot` and a 15 s heartbeat.
- Only the bootstrap endpoint accepts a token for login. Streams resume only from the `cursor` query parameter, never `Last-Event-ID`: no `cursor` means `resync: true`.

### Custody and outcomes

- An acknowledgment means the Agent accepted custody; completion is separate. A browser disconnect never cancels accepted work. The daemon keeps a bounded mailbox and replay ring across web-process restarts; a replay gap reloads authoritative history. A daemon restart makes a new epoch and invalidates old mutations. The browser is never a prerequisite for Agent progress.
- A lost response: **Check message status**. The draft stays and is never resubmitted automatically. After a daemon crash the outcome can be unknown even when the input is in history; review before resending. Exactly-once across crashes is not promised. A user-directed new submission uses a new ID.

### Admission

- 16,000 UTF-16 code units (the textarea's measure), 128 KiB JSON bodies (room for non-ASCII and escaping), 32 active requests, 4,096 retained receipts. At capacity the oldest settled receipts go; active turns (failed deliveries not yet finished included) stay. Duplicate or conflicting IDs are caught while their receipt is kept; an evicted ID reads back unknown, so never rely on indefinite deduplication.
- Receipts are journaled to `~/.tomo/data/web/requests.jsonl` (append-only, `0600`, fsynced before the browser hears "accepted"), so an ID resent after a restart is still recognised.
- A request accepted but never settled before the daemon stopped is **not re-run**: it reads `interrupted`, its recorded bubble gets an "Interrupted" badge, and the owner's session gets one note on its next turn (marked given only after it is written and fsynced to the pending-notes file; a failure repeats it on the next start rather than skip it). Its text is kept until found in the transcript or resent or dismissed in the browser (on its pending or history bubble). Such requests are always in the snapshot, outside the 128-request window.
- A resend dismisses the original only once the resent text (or an edit keeping half of it) is accepted; clearing the composer cancels it.
- With 64 interrupted requests (or half the snapshot budget) waiting, new browser messages get `503 interrupted_backlog` rather than drop any. An unreadable journal: `503 journal_unavailable`, and the file is never rewritten.
- Delivery uses a 2 MiB mailbox and 256 KiB maximum events; oversized or unavailable outlets take the delivery-failure path.

### History

100 records a page, 1,024 files / 64 MiB scanned per request, 2 MiB responses. A malformed cursor is 400; rotation is 409 (the browser reloads the first page); scan or response limits are 413; unreadable or ambiguous history stays unavailable. Pages rescan the bounded history; use the CLI for larger archives.

## Security and operations

- **Token.** The web child keeps a random 32-byte token in the runtime home's `web-token` (normally `~/.tomo/web-token`), `0600`. A valid one survives restarts and upgrades; a missing, malformed, symlinked or wrongly permissioned one is replaced atomically under the file lock (logged). If it cannot be persisted safely the UI fails closed; messaging continues. Access URLs go to `web-access.log` in the runtime home (atomic, `0600`); keep it out of bug reports. Logs redact the token format, also when a tool prints the file. To rotate: stop Tomo, remove `web-token`, restart (old cookies become invalid).
- **Authentication.** Bootstrap needs the token or a signed cookie; every other API (history and SSE included) needs authentication. Cookies are bound to the exact origin, last 30 days, survive restarts while the token is unchanged, and are Secure over HTTPS. CSRF tokens expire after 12 hours; a definite `invalid_csrf` refreshes bootstrap and retries once with the same request ID and epoch. Network failures and epoch changes never resubmit.
- **What it stops.** The private token file keeps out another OS account or a sandbox without access to it (except [pairing by Tailscale identity](#pairing-by-tailscale-identity), on by default once `web.externalOrigin` is set; see its trade-off). It cannot stop a process running as the owner or an environment sharing the owner's files. Exact Host / Origin checks, same-origin Fetch Metadata, a required API header, CSRF and a restrictive CSP stop hostile websites; a browser must send `Sec-Fetch-Site` (older ones are rejected). Chromium is covered by the E2E suite. Assets are local; markdown cannot run HTML or scripts or fetch remote images.
- **Process.** HTTP, assets and history reads run in a supervised process with memory, startup, IPC and connection limits. A busy port, crash or hung startup is retried with capped exponential backoff (up to 5 minutes) while the daemon runs; the counter resets after 5 healthy minutes. Backoff logs an error; `tomo status` shows the web line (listening, or down with next retry and last failure). Channels keep working. No UI request can call a generic file, command or Agent RPC.

## Private access through Tailscale Serve

How Tomo for iOS (and your other devices) reach the web UI. On the Mac:

```sh
tomo web --tailscale
```

- It checks Tailscale is installed, signed in and has a `.ts.net` name, asks before running `tailscale serve --bg http://127.0.0.1:<web.port>` (`--yes` skips the question), writes the HTTPS address into `web.externalOrigin`, offers to restart Tomo, and prints the address and how the iOS app pairs.
- It changes nothing, and says why in one sentence, when Tailscale is not installed, signed in or connected; Serve already sends that address elsewhere; or Funnel is on.
- With Serve already set up only `web.externalOrigin` is written. `TOMO_TAILSCALE_CLI` names the `tailscale` binary when it is not in a usual place.
- `tomo doctor` warns when Serve sends this Mac's address to Tomo but `web.externalOrigin` is unset or different (Tomo answers `403 invalid_host`; the iOS app reports "no Tomo found" or a wrong address), or when `web.externalOrigin` names an address Serve does not send to Tomo. It fails the check when Funnel is on for it.

By hand: [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) on the same host terminates HTTPS and forwards to loopback:

```sh
tailscale serve --bg http://127.0.0.1:9465
```

Copy the exact HTTPS origin Serve reports into `web.externalOrigin` and restart Tomo:

```json
{ "web": { "externalOrigin": "https://test-node.test-tailnet.ts.net" } }
```

- Open the Tailscale access link on a tailnet device: `tomo web` prints it once Tomo runs with that address; it is also in `web-access.log`.
- The proxy must preserve Host and Origin. The allowlist is the exact local origin plus this one HTTPS `.ts.net` origin: no wildcard, suffix matching, LAN listener or forwarded-header trust (pairing, below, is the one exception). Authentication is mandatory on both; cookies do not cross between them. Restrict who can reach the service with tailnet access rules.
- **Never use Tailscale Funnel**: it exposes the service to the public internet, which is unsupported. Tomo changes Tailscale only in `tomo web --tailscale`, after asking; never turns Funnel on; that command and `tomo doctor` refuse an address with Funnel on. Tested with equivalent proxy Host / Origin requests; a live tailnet smoke test is an operator check.

### Messages from Tomo for iOS

The iOS app uses the browser's API with an `X-Tomo-Client: ios/<version>` header; the inbound stamp then names the source `tomo-ios` instead of `web` (`[tomo-ios · Wed 2026/12/02 17:12 PST] …`). Nothing else changes: channel `web`, same owner session, replies, receipts and transcript. Only the header counts (a body `client` is dropped), only `ios` or `ios/<version>`; without it the stamp says `web`.

### Pairing by Tailscale identity

Once `web.externalOrigin` is set, a device signed in to Tailscale as the owner gets the access token without typing it (the iOS app finds Tomo on the tailnet and pairs in one step). Off with `web.tailnetPairing: false`:

```json
{ "web": { "externalOrigin": "https://test-node.test-tailnet.ts.net", "tailnetPairing": false } }
```

- `GET /api/v1/pair` (no login, usual API headers): `{"service":"tomo","pairing":true|false}`, nothing more. `pairing` is true unless off, for a request on the `externalOrigin` Host.
- `POST /api/v1/pair` (usual headers, exact Origin): `{"accessToken":"tomo_web_…"}` only for a request on the `externalOrigin` Host, with no `Tailscale-Funnel-Request`, and exactly one `Tailscale-User-Login` equal (case-insensitively) to the owner's login. Otherwise 403 `tailnet_pairing_off`, `tailnet_pairing_unavailable`, `tailnet_identity_required`, `tailnet_owner_unknown` or `tailnet_identity_refused`, no token.
- The owner's login: `web.tailnetOwner`, else the user owning this machine's node from `tailscale status --json` (at most every 5 minutes; the CLI on PATH, in Homebrew's or /usr/local/bin, or inside /Applications/Tailscale.app). The Mac app's binary acts as the CLI only with `SHLVL` set (else it tries to start its GUI), so the lookup sets it; non-JSON output counts as failure and the next place is tried. A tagged machine has no owning user: set `web.tailnetOwner`.
- Each refusal is one daemon log line (the same line at most once a minute, 20 lines a minute at most) with the code, the login Serve gave, and for `tailnet_owner_unknown` why (`cli_unavailable`, `cli_failed`, `unreadable`, `tagged`, `no_owner`), e.g. `Tailnet pairing refused: tailnet_owner_unknown (cli_failed: …) for Tailscale login user@example.com.` Never the token.
- Trusted: only devices of the owner's Tailscale login. Serve deletes client-sent `Tailscale-User-*` headers and sets them from its own WhoIs, for user-owned devices only: a tagged device gets none, a shared-in device carries its own user's login, Funnel traffic is marked `Tailscale-Funnel-Request`. All refused; never on the loopback origin.
- The trade-off: the listener is loopback-only, so the network cannot forge the header, but any process on this machine can, including another OS account or a sandboxed app that cannot read `web-token`. On a shared machine, or with software you do not trust, set `web.tailnetPairing: false`.
- It hands out the existing token, not a new credential; each grant is logged (without the token). To revoke, rotate (stop Tomo, remove `web-token`, restart); every device pairs again.

## Development and validation

Code rules for the browser UI (Radix non-modal, `chunk()`, Motion, press, the chat glide): `web/AGENTS.md`. Facts below are what it does not say.

### Stack and look

- React + Tailwind v4 (`@tailwindcss/vite`) + shadcn/ui (new-york, Radix, lucide). Components in `web/src/components/ui` (shadcn CLI, `@/` alias); colours, radius and fonts are shadcn tokens in `web/src/styles.css` for light and `.dark`. `.dark` is set on `<html>` for an explicit dark theme, or the system theme while the OS is dark.
- Type: Tomo's replies and the brand in Source Serif 4 (400/600, self-hosted Latin subset in `web/src/fonts`, SIL OFL, licence in `dist/web-assets/THIRD_PARTY_LICENSES.txt`); everything else in the system sans. Chinese is always PingFang SC (the serif's `unicode-range` is Latin-only; both stacks name PingFang before any generic). Monospace for code, paths, config keys, tool calls and their I/O.
- The chat's scrolling is shadcn's Message Scroller: behaviour from `@shadcn/react` (spacer sized through `element.style`), styled parts in `web/src/components/ui/message-scroller.tsx`, Tomo's use in `web/src/chat-scroller.tsx` and `web/src/chat-rows.ts` (the row rules are that file's header). The styled copy leaves out `contain: content` and `content-visibility: auto`: both make a row the containing block for `position: fixed` descendants, trapping the image overlay. Remounted per conversation and when the history's revision changes, so each opens at its last turn. The docs' inline pre-scroll `<script>` is not used (CSP; messages load on the client).
- Chat motion (`web/src/chat-glide.ts`): a send's bubble waits up to 400 ms for the send's answer if the stream shows it first. A picture sent from this tab keeps its size and local copy until the filed one loads. The glide never plays for a reader up in the history, on opening, on resize, for what came while hidden, or under reduced motion.
- Motion specifics: overlays spring open from their trigger and stay mounted, clicks passing through, until closed; a tooltip fades in 150 ms easing 3 px from its trigger, out quicker; disclosures (collapsible, More / Less, Show more, "N more", the MCP form) open through height and fade; swapped icons (copy / copied, send / stop, pause / play) cross-fade with a slight scale; the Tasks count pops and rolls; the reply strip and an attachment leave as they came (sent, they go at once); a deleted cron job or removed MCP server fades and its list closes up; a taken-back tapback fades. None plays on first render, reload or conversation switch. Views and Study pages fade in 160 ms (`--motion-view`) while the old view goes at once; content behind a placeholder fades in (180 ms) only if the placeholder showed (past `--motion-wait`, 300 ms).
- Theme: `switchTheme` (`web/src/theme.ts`) crossfades over `--motion-move` where view transitions exist; `data-theme-switch` on `<html>` turns element transitions off meanwhile (or for the one frame of a flip).
- First paint carries only Motion's small `m` components and `AnimatePresence`; its features (layout included) load right after in one chunk.
- Press (`data-press`): Disabled controls, text links and tabs do nothing. The browser tap highlight is off (a passive `touchstart` listener lets iOS Safari apply `:active`); the text cursor and native controls take the primary colour.
- Focus: an overlay, rail or menu hands focus back to its opener on close, but rings and focus tooltips show only for keyboard focus (`:focus-visible` with no click or tap since the last key; `web/src/input-modality.ts` keeps `data-input` on `<html>`; the `focus-visible` variant and `TooltipTrigger` read it). Text fields keep their ring; hover tooltips are unaffected. Window-covering overlays (the image view) render on `<body>`.

### Loading and rendering

- First paint needs the entry chunk, the React chunk (separate so its hash and cached copy survive releases) and one small shared chunk, all `modulepreload`ed. The Study, screen window, task view and three.js are lazy chunks (same origin: `script-src 'self'`); all CSS is one stylesheet. index.html preloads the regular serif woff2.
- `/assets/*` (content-hashed) are `Cache-Control: public, max-age=31536000, immutable`; index.html, icons and the manifest `no-store`. JS, CSS, HTML, SVG and the manifest are compressed (brotli, else gzip, per `Accept-Encoding`) once per file version, in memory. Markdown uses GFM's parser only.
- Re-renders are kept to what changed:
  - The composer (`composer.tsx`) owns the draft, tray, send state machine and status line (`StatusLine`'s one-second clock), so those re-render only it; rows reach it through `ComposerHandle`.
  - Tool events are not React state: `createWebStore` (`web/src/use-web.ts`) hands them to `onToolEvent` listeners; `useSessionTools` re-reads the transcript and changes state only on something new (`mergeTools` returns the same state otherwise).
  - Recorded messages are memoized: `Text`, `MessageBody`, `parseHistory` (cached per message object), and `RecordedMessage` (`conversation-rows.tsx`, a `memo` on its own props and one stable `RowActions`). `mergeLatest` (`use-history.ts`) keeps unchanged message objects and returns the page itself when nothing changed.
  - **A new value a recorded row reads must be one of its props** (derived for that row), or it goes stale; never pass a fresh object or closure per render, or every row re-renders.
- **A view's chunk that does not load** (`chunk()`, `web/src/chunk.ts`): the web process keeps each replaced bundle's hashed files in `~/.tomo/data/web/assets/` for 7 days (`src/web/kept-assets.ts`; same for a rebuilt checkout and `npm install -g`). While the server is away the load retries until it is back (after 12 s the view says so). When the chunk is gone or the browser keeps the failure (WebKit), the page reloads once into the view asked for: at most once in 10 minutes per tab, carrying the chat draft and finished uploads (`web/src/safe-reload.ts`). Not while a message (to a sub-session too) or upload is on its way, a reply or resend is being written, or another field holds text: then the view says it "didn't load", with **Reload**.

### Build and test

```sh
npm ci
npm run lint
npm run build
npm test
npx playwright install chromium
npm run test:e2e
```

- The browser E2E test uses the real HTTP, CSRF, child-process RPC, router, Agent, delivery pipeline and session store; only the SDK and messaging transport are deterministic doubles. Runtime paths are temporary; no real account or daemon. No screenshots (the gallery makes those). CI runs lint, strict TypeScript, Vitest coverage on the Node matrix, and Chromium E2E on Node 24.
- `npm run build` puts browser assets in `dist/web-assets`; `npm pack` ships them. `npm run dev` serves the built assets, so rebuild after frontend changes; the daemon starts no Vite dev server.

### UI gallery

`npm run web:gallery` builds, then screenshots every surface and state for review by eye: the rich conversation (markdown, tables, code, an image, a quote), tool rows open and closed, hover and focus, the composer (focus, refused, delivery uncertain, working with a draft and an attachment), the empty chat, the phone drawer, the session menu, the Tasks rail (and `tasks-full`: every row state, 1500px tall), a sub-session chat, a subagent transcript, the scheduled list, every Study tab, the cron confirm and compact dialogs, the screen window, a read-only group, Home with and without WebGL, the locked page and the disconnected state. Each at desktop 1440×900, laptop 1280×720, tablet 820×1180 and phone 390×844, light and dark, device scale 2.

- It runs `tests/gallery/ui-gallery.gallery.ts` (its own `vitest.gallery.config.ts`; not in `npm test` or `npm run test:e2e`) on the E2E stack and doubles. The browser clock is frozen and seeded timestamps, zone and locale fixed, so shots match run to run (times the server takes from its own clock still follow real time).
- Shots go to the ignored `test-results/gallery/` as `<surface>-<state>-<viewport>-<theme>.png`, with `index.html`, a contact sheet by surface, light and dark side by side. A step whose control is missing is listed in `failures.json` and atop the sheet, and the command exits non-zero. A full run takes several minutes.

```sh
npm run web:gallery                              # everything, into test-results/gallery/
npm run web:gallery -- --only study,phone-dark   # only names containing one of the substrings
npm run web:gallery -- --dir /tmp/gallery-after  # another folder (or GALLERY_DIR=...)
node scripts/ui-gallery.mjs --sheet-only         # rebuild index.html from the PNGs already there
```

`GALLERY_LOCALE=zh-CN` switches the browser language (steps finding a control by its English name then fail and are listed). `--only` keeps the folder's other shots; without it the folder is emptied first. Before/after: run from two checkouts (e.g. a `git worktree` of `main` and your branch) into two folders and open both `index.html`:

```sh
(cd ../tomo-main && npm ci && npm run web:gallery -- --dir /tmp/gallery-before)
npm run web:gallery -- --dir /tmp/gallery-after
```
