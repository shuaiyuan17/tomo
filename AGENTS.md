# AGENTS.md

Rules that hold everywhere, and where to read the rest. Each area keeps its own rules in a `AGENTS.md` next to its code. **This file stays under 10 KB** (`tests/agents-md.test.ts`): a rule about one area goes in that area's file, or in the header of the module it is about.

## What is Tomo

Tomo is a personal AI assistant that lives in messaging apps (Telegram, iMessage). It runs as a long-running Node.js daemon on the user's machine, powered by the Claude Agent SDK. The optional local web channel shares the owner's DM session; group conversations are read-only in the browser, and the owner's sub-sessions (`task:` keys), their own and those groups started, can be written from the Tasks rail.

Published to npm as `tomo-ai` (`npm install -g tomo-ai`). Runtime data lives at `~/.tomo/`.

## Commands

```bash
npm run build                  # tsc — compile src/ → dist/
npm run dev                    # tsx watch, foreground with hot reload
npm run lint                   # eslint (src/ + tests/ + web/); old violations in eslint-suppressions.json
npm run lint:prune             # drop suppressions you fixed (lint fails until you do)
npm run deps:check             # no import cycle in src/ (.dependency-cruiser.mjs)
npm run deadcode               # knip: unused files, exports, dependencies
npm run typecheck:tests        # tsc over tests/; new test files are picked up by themselves
npm test                       # vitest — full suite
npm run test:coverage          # with the coverage floor (vitest.config.ts)
npx vitest run tests/<file>    # single test file (shared fixtures in tests/helpers/)
```

Baselines (`eslint-suppressions.json`, the coverage floor) only move one way: never add a suppression or lower the floor to get a change through.

## Read before you change

Open the file yourself: it may not load on its own (editing only a test, reading with `cat`, another coding agent).

| Changing | Read first |
|---|---|
| Turns, live sessions, steering, delivery, the inbox, system prompt, group privacy and sandbox, commands | `src/agent/AGENTS.md`, then `docs/turn-dispatch-invariants.md` |
| Sub-sessions, cloud tasks | `src/agent/subsessions/AGENTS.md`, then `docs/subsessions-invariants.md` |
| Session registry, transcripts, session keys | `src/sessions/AGENTS.md` |
| Compaction, rollups, pruning, anything that rewrites a JSONL file | `src/lcm/AGENTS.md` |
| Text people read (chat replies, notices, web UI) | `src/i18n/AGENTS.md` |
| Web server, web channel, auth, the Tasks feed | `src/web/AGENTS.md` |
| Browser UI | `web/AGENTS.md`, `docs/web-ui.md` |
| Tomo's home (the 3D room) | `src/home/AGENTS.md` |
| Scheduled jobs | `src/cron/AGENTS.md` |
| Config keys, privacy as the owner sees it | `docs/configuration.md`, `docs/permissions-and-privacy.md` |
| A path by which text or a file leaves Tomo, a sanitising step | `docs/outlets.md` |
| Tests, the merge gate, what a feature PR owes | `docs/regression-confidence.md` |

## Where things are

- `src/cli.ts`, `src/cli/`: commands; `cli/start.ts` wires the daemon.
- `src/config.ts`: the config, built at import from `config.json` and the environment; `src/config/`: one module per section.
- `src/agent.ts`: the `Agent`: takes channels (`addChannel`), starts and stops, notifies the owner, and is what the CLI and cron call. `src/agent/agent-parts.ts`: `buildAgentParts`, the collaborators it is built from, in build order (`src/agent/AGENTS.md`), and `toolPorts`, the ones Tomo's MCP tools are built from. `src/agent/`: the collaborators: ingress (`inbound-dispatcher.ts`, the front door; `inbound-queue.ts`, accepted work until its turn starts), turn execution, delivery.
- `src/owner.ts`, `router.ts`, `people.ts`: who is who, admission, session keys, summons.
- `src/channels/`: Telegram, iMessage (`imsg`), local web. `src/web/`: the supervised HTTP/SSE process. `web/`: the browser UI.
- `src/sessions/`: registry, transcripts, pending notes, summons. `src/lcm/`: context management. `src/memory/`: the memory tools' store.
- `src/db/`: SQLite (`data/tomo.db`). `src/cron/`, `src/todos/`, `src/usage/` (cost history), `src/credentials/` (credential broker), `src/permissions/` (`request_permission`).
- `src/mcp/`: the `tomo-internal` MCP server and its tools, defined with `defineTool` (only `claude-server.ts` hands them to the Agent SDK). `src/runtime/`: the runtime-neutral types, and `opencode/`, the second runtime's own modules. `src/workspace/`: the system prompt.
- `src/shelf/`: the Shelf (`<workspace>/shelf/`, what Tomo made for the owner; `docs/web-ui.md`).
- `src/watch/`: event bus and `tomo watch`. `src/metrics/`: Prometheus and activity log (Grafana stack in `contrib/observability/`).

## Session keys and the owner

- **The owner**: `dm:<owner.name lowercased>`, ONE session across Telegram, iMessage and web. `owner.name` IS the session id and is never rewritten; the label people see is `owner.displayName`.
- **Groups**: `<channel>:<chatId>`, never unified (unless `/summon`ed into the owner session).
- **Sub-sessions**: `task:<id>`. Not a DM, not a group, no chat of their own.
- **Spaces**: `space:<id>`, the owner's own conversations from the web (`src/spaces/`). No chat, and no tools but their own memory tools (`spaceMemoryTools`) whatever their context says (`sdkOptions`, `buildOpencodeRequest`, `buildTomoInternalTools` all key on the session key). A project (`Space.coordinator`) has tools: `isProjectSessionKey` is the one judge (`docs/spaces-design.md`).
- A raw `<channel>:<chatId>` DM key is legacy history; none is created any more.

Never parse a key or build a transcript path by hand: use `src/sessions/keys.ts` (`rawSessionKey`, `dmSessionKeyForIdentity`, `isDmSessionKey`, `isGroupSessionKey`, `parseRawSessionKey`, `sessionKind`; `tests/session-keys-built.test.ts` scans for hand-built ones) and the store or `transcriptFileStem`.

**Admission fails closed** (`OwnerRouter.isAllowed`): a DM only from one of the owner's handles (channel allowlists govern groups only), a group only when allowlisted. A channel with no allowlist is not open. The owner writes over iMessage, never SMS or RCS, whose sender number can be spoofed: the imsg channel drops a DM row chat.db does not say came over iMessage, and gives such a row in a group no `senderId` (`ImsgChannel.rowOrigin`). Owner-only commands go through `isOwnerSender`. Compare iMessage handles only with `matchesChannelBinding` / `isOwnerHandle` / `normalizeImessageHandle`, never `===`. Agent tests skip admission by default; a test about it calls `useRealAdmission()`.

## Message flow

1. A channel hands a message to its `onMessage` handler, which `Agent.addChannel` points at `InboundDispatcher.enqueueMessage()`: admission, then the durable inbox, then custody goes back to the channel. Work is serialized per session key.
2. `TurnRunner` → `LiveSession.send()` → the SDK. Each completed assistant block ships to the channel as it closes (no partial-token streaming).
3. After the `result` event the joined response drives only the transcript, logging, and the silence and error policy.

`agent.sendNotification(text)` messages the owner without a model call. With no owner configured it falls back to the first non-group session; it never goes to a group.

## Rules that hold everywhere

- **Unreadable is not empty.** Only ENOENT means "nothing there". A store that cannot be read refuses or keeps its last good state; it is never rewritten from nothing, and no cleanup acts on it.
- **A JSONL rewriter keeps the lines it cannot parse** (`preserveUnparseable: true`, `serializeJsonlRecord`; `src/lcm/AGENTS.md`).
- **Read-modify-write holds the lock** (file lock or `BEGIN IMMEDIATE`) from read to write: the daemon, the CLI and the web process share these files.
- **Never retry a failed write in a loop**: wait for a timer or the next save. A failure that persists would spin.
- **Schema migrations in `src/db/schema.ts` are append only.** A running process never moves a damaged `tomo.db`: it throws `DbDamagedError`, and `tomo db repair` fixes it with Tomo stopped (`~/.tomo/tomo.lock` proves that). Only `db/sqlite.ts` loads `node:sqlite`.
- **Only `formatTomoEvent()` (`src/tomo-event.ts`) composes harness messages** (cron, heartbeats, nudges, delegates). It escapes the body so user text cannot close the envelope; an envelope a person types reaches the model neutralised (`neutralizeTomoEventTags`). Readers accept the old `System:` / `[System: …]` forms too (old transcripts are never migrated), but the prompt gives a new message in those forms no harness standing: anyone can type one.
- **Private memory never reaches a group**, on any path: prompt, tools, shell, attachments, delivery. An unknown audience counts as a group. The one exception is a group the owner set to `unsandboxed`: its shell has full trust.
- **The Managed Agents API key never goes into `process.env`**: every local session would bill to it.
- **How Tomo works goes in code-side prompts, events or tool descriptions**, not in `defaults/` workspace files: those are copied once and are the owner's from then on (`tests/workspace-defaults.test.ts`).
- **The daemon claims its pid file before any `await`** (`startForeground` in `cli/start.ts`), or two can start side by side. Recovery runs before channels ingest; the cron scheduler starts after `agent.start()`.
- **What is translated**: fixed text Tomo writes to people. Not translated: anything the model reads, model output, logs, the CLI.

## Code conventions

- ESM, TypeScript strict, imports end in `.js`, named exports only.
- A comment says why, an invariant, or a hazard the code cannot show. No history ("previously", "no longer", "used to"), no PR or issue numbers, no record of a review discussion, no restating what the next line does.
- Log through `log` from `src/logger.ts` (not from `watch/bus.ts`, which the logger publishes to).
- Config values are zod-validated: invalid entries collect into `configIssues` and `assertConfigValid()` refuses daemon startup (repair commands like `tomo config` still run).
- A dependency the daemon must wire is checked where it is built, with `satisfies AllDeps<…>` (`src/all-deps.ts`).
