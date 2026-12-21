# src/agent/subsessions (and ../managed)

A long task runs in its own SDK session under `task:<id>`. What it keeps true, rule by rule with the code and test for each: **`docs/subsessions-invariants.md`. Read it before changing behaviour here.** Config and what the owner sees: `docs/configuration.md#sub-sessions`.

- **A feature with its own state gets its own file, not `service.ts`.** `service.ts` stays one file: the state machine at work (schedule, drive, settle, pause, `transition`) and the composition root, whose invariants read well only together. `planNextTurn` (`turn-plan.ts`) gets one task's in-memory facts and the time, reading no stores and changing nothing; `turn-settlement.ts` computes a settlement's changes from the record inside `store.update`; the service owns the write, retries and follow-up transitions. Each stateful collaborator (`report-delivery.ts`, `task-input.ts`, `table-upkeep.ts`, `check-backs.ts`, …), and any new timer, retry, throttle or reminder, is a class reaching the service through a small host object (`service-host.ts` plus the members it needs). Per-turn state goes on `TurnInFlight` or `TurnTally`, never in a new collection keyed by task.
- **The table is the truth** (`subsessions` in `tomo.db`). Every status change goes through `SubsessionStore.transition`; tests throw on an illegal one, production logs and refuses. Whether a turn is in flight is never persisted.
- **The owning scope is only in the record** (`parentKey`). A group's own chat spawns into it when it is the owner's equal or has `subsessions` on (`mcp/internal-server.ts`); a group's task's reach is `taskAccess` (`permissions/group-policy.ts`), never more than the group's own. Delivery, notices, the report and the privacy bar are resolved from it, and an unknown task counts as a group. A group's task never reaches the owner's DM. The owner's web view lists every group's task too and writes to one (message, Done) as that group's scope (`SubsessionWiring.webSubsessions`), so its words and report still go to the group.
- **One scheduler.** Every autonomous start lands in `queued`, and only `schedule()` makes it `active`. The owner's own word never waits for a slot.
- **Only stored origin makes input the owner's** (`from: "owner"`, `checked`), never its text. The main session's note is `from: "main"`: it answers no `task_ask` and is never the owner's yes. It lifts only the pauses in `MAIN_RELEASABLE_PAUSES`.
- **Input is append-only, at-least-once, never dropped.** It leaves only in the write that records the turn that carried it. Input sent while a turn runs joins that turn at its next tool batch (`takeMidTurnInput`, from the session's PostToolBatch hook) only on a backend with `traits.midTurnInput`; and only through the hook of the session it was built with (`armMidTurnInput`: a fresh nonce per session, in memory only, never on disk). Every envelope it hands over carries that nonce (the text lands inside a tool result, which a tool could forge), and what joins mid-turn only steers: the prompt never takes it as the owner's yes, and an answer that ends a wait for the owner never joins (`joinsBefore`). Joining raises the turn's `through` in memory and writes nothing (I10).
- **Turns are silent.** A task speaks only through `task_reply`, `task_ask` and `task_finish`, always via the owning session; "handed over" is said only once the note is on disk. Only a harness notice whose note cannot be saved, or one about the list while the registry is unreadable, goes straight to the chat (`tellDirect`, `noticeOwner`).
- **A task's pull requests are read from its own shell calls** (`pull-request-refs.ts`: a real `gh pr create` / `glab mr create` and the link in its output); a doubtful one is left out. Title and state are other people's words: kept in memory for the web UI (`pull-request-watch.ts`), never on the record, in a prompt or in `task_status`. Only the owner's tasks are asked about, only on a host `gh` / `glab` has a login for.
- **Unattended, so fenced**: no external MCP server, no claude.ai connector, nothing the CLI discovers itself (`strictMcpConfig`, `skipMcpDiscovery`).
- **A failed write is retried by timer** (`SETTLE_RETRY_MS`), never re-kicked at once.
- **Recovery runs before any channel ingests**, is one idempotent pass, and dispatch opens only after the inbox replay. Every destructive cleanup asks `mayCleanUp()`. An unreadable registry or cron store means "unknown", never "none".

## Cloud tasks (`../managed`)

A record with `backend: "managed"` runs on Claude Managed Agents behind the same `TaskBackend` (`backend.ts`), found in one table (`backends` in `task-backends.ts`, keyed by `record.backend`). Ask a backend's `traits` (Claude quota, `/compact`, local files), never its name, for anything another backend could share; only cloud matters (spend cap, repository, secrets check, remote session) are keyed to `managed`. `task_*` calls run here, deduped by event id.

A local task on an OpenCode-served model (the owner's, or a `groupFullAccess` group's, `runtimes.opencode` on) keeps `backend` unset: `backendFor` gives it the local backend with `OPENCODE_TRAITS`, from the selector the session manager uses (`deps.opencode`), so traits match the runtime. Its resumable conversation is its OpenCode link (`deps.opencode.hasSession`); `hasSessionLink` counts Claude links only.

- **Only the owner's DM or a `groupFullAccess` group starts one** (`spawn`), as for acp: a group with only `subsessions` gets local tasks.
- **The API key is passed explicitly, never through `process.env`**: every local session would bill to it.
- **The read-write GitHub PAT stays on this machine**, used only by `push_branch` / `open_pr` on the task's own branch (`tomo/<id>-<slug>`). The remote session gets the read-only one, as a session resource.
- The brief and every later message are checked for secrets before they leave (`secrets.ts`).
- Only the owner's own word raises a spent budget.

## Agent CLI tasks (`../acp`)

A record with `backend: "acp"` runs in another vendor's agent CLI over ACP (`acp/client.ts`, our own v1 client; `acp/backend.ts`). Its `task_*` calls come back over `tomo task-bridge` and run here. It is outside every Claude-session hook, so:

- **Owner's own DM, off by default** (`acp.enabled`), or a `groupFullAccess` group (`ownerEquivalentScope`, `permissions/group-policy.ts`): never any other group's task. `mayRun` checks the scope again before every turn, so a group taken off the list loses its running tasks. Starting one only when the owner asks is a convention (the tool description), not a check.
- **Pinned `sessionOptions`, checked after every new or resumed session**; no prompt goes out on a session where one did not take.
- **Antigravity** (`acp/antigravity.ts`): read-only; its session is never opened in the repository (it runs `.agents` hooks unsandboxed), its settings are Tomo's own, and a sandbox check passes before the task's first prompt of every process.
- **Only calls to the bridge are approved**; every other permission request is refused (approval = outside the sandbox).
- **Stop kills the process group** (a cancel leaves running commands alive). Preserve the cause: daemon shutdown is not an owner stop. A broken pipe, setup deadline or prompt inactivity timeout fails the turn; wait for the old process to exit before resuming.
