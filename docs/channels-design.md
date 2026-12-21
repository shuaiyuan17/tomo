# Owner channels: design proposal

Status: proposal, nothing built. Questions for review are at the end.

## The need

The owner wants conversations of their own making beside the main DM: create one, name it, give it its own instructions, pin it to the sidebar or not. Each is a separate session with a lean context. A typical first one is a rewrite channel: paste a draft meant for a chat app, get it back in the owner's voice, copy it with one click. Used dozens of times a day, so it has to be fast, without a smaller model.

How a channel links to the main DM (shared memory, hand-offs, forwarding) is left for a later design. In this proposal a channel stands alone: it reads no memory, writes no memory, and nothing moves between it and the DM.

## Proposed shape

**A channel is a folder plus a session.** `<channels dir>/<id>/` holds `channel.json` (name, pinned, context mode, model) and `instructions.md`, which the owner reads and edits in the channel. The session key is a new kind, `channel:<id>`; ids come from a persistent counter (`c1`, `c2`, like the sub-sessions' `s1`, `s2`), the name is only a label and can change.

**Its own lean runner, not the owner DM's turn.** A channel turn is a `query()` with the isolation of `src/memory/verify-session.ts` (no setting sources, plugins, skills or agents, the cross-session guard, cwd outside the workspace) and, unlike it, no MCP server at all: system prompt = a short fixed preamble from code + `instructions.md`, `tools: []`. No SOUL, memory index or tool descriptions. That this is where the speed comes from is an expectation; the first PR measures it against the owner DM. The model is the owner DM's unless `channel.json` names one.

**Context mode, per channel.**
- `fresh`: every message is answered on its own, with no conversation history (`persistSession: false`). The rewrite channel uses this. The only thing that carries over is the edit examples below, which the owner turns on and can clear.
- `thread`: the channel keeps its conversation and is compacted at a small budget, for channels where follow-ups matter.

Either way the channel's history is stored and shown (its own transcript under `channel:<id>`), and never enters the owner DM's context.

**Streaming.** Text deltas (`includePartialMessages`) go to the browser as they come, with a copy button when the reply ends. Stop aborts the call. While a channel is open the daemon may keep one call pre-spawned and waiting for its input, used once and replaced, to hide the CLI's start-up (question 6).

**Learning from edits.** Under a reply: "Paste what you sent". The pair (reply, sent) is kept with the channel. The newest few pairs, bounded by count and size, go into the system prompt as examples (a per-channel switch, on by default; pairs can be deleted one by one or all). They are text the owner pasted, so they carry no outside party's instructions. "Suggest changes" runs one more isolated call over `instructions.md` and the unprocessed pairs and shows a proposed new file as a diff; the owner accepts or edits it. Instructions are never changed without that click.

**Web UI.** "New channel" (name, optional instructions or a starting example), a pinned channel listed in the sidebar under the conversations, every channel reachable from the command palette, an Instructions tab with the editor and the suggested changes. The repository ships only an example (`docs/examples/channel-rewrite.example.md`); no one's real instructions. The diff view and editor are bundled (CSP `style-src 'self'`, no injected styles); links in a channel get no previews, since drafts are private.

## Privacy and access

- Owner only: reads behind `owner-read`, writes behind `owner`. Channel deltas and history replay do not go out on a gate weaker than `owner-read` (the shared stream's `stream` gate is not enough; question 4). Transcript writes stay in the daemon. Groups, sub-sessions and chat channels have no path in.
- A channel's call has no tools, so pasted text cannot make it read, write or send anything.
- Instructions and history are private content (instructions are often drawn from private memory); question 2 is where they live and which guard covers them.
- Usage: every channel turn, suggestion and compaction goes to the usage ledger, failed and stopped ones included, attributed to the channel.
- OpenCode: a channel whose model would run on OpenCode is refused with a clear message, never silently run on Claude.

## Not in this proposal

- Any link between a channel and the owner DM (memory, hand-offs, forwarding, notifications).
- Tools inside a channel.
- Reaching a channel from Telegram or iMessage.
- Sending a reply anywhere; copy only.

## Questions for review

1. **The word "channel".** In the code a channel is a transport (`src/channels/`, `Agent.addChannel`). Keep "channel" in the UI and use another code name (`space`, `room`) for the key and modules, or rename one side?
2. **Where channels live.** (a) `memory/private/channels/<id>/`: the group guards already keep it out of groups, but the web process never touches `private/` today (the Memory page leaves it out entirely); it would have to go through a daemon RPC for these files only. (b) `<workspace>/channels/<id>/`: served by the web child like the persona files, but it has to join the group sandbox's deny list and the attachment filters. (c) `~/.tomo/data/channels/`, beside the transcripts: denied to sandboxed groups like the rest of Tomo's state, and as readable as the DM transcripts to an unsandboxed group's shell. Proposal: (c), since a channel's history is no more sensitive than the DM transcripts already there.
3. **A new session kind.** `channel:<id>` beside `dm:`, `task:` and groups means `sessionKind`, the registry, the web catalog and the audience checks learn it; it would never go through the inbound dispatcher or `TurnRunner`. Today `channel:c1` would parse as a raw `<channel>:<chatId>` key and yield a private reply target, so `parseRawSessionKey`, legacy migration and delivery must exclude it explicitly, with tests. Acceptable, or should channel history stay out of the session registry altogether (its own store)?
4. **Token streaming.** The chat ships whole blocks. A new SSE event for channel deltas would need the shared stream to filter it by an owner check, which it does not do today; a streamed response body on the POST (gate `owner`) keeps it off that stream. Proposal: the POST body.
5. **Pinning.** In `channel.json` (same on every device) or per browser?
6. **Runtimes and pre-spawning.** Claude only at first, channels disabled under OpenCode? Pre-spawn a call, or measure the plain spawn first?
