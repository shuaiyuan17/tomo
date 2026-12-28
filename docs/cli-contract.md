# What Tomo takes from the Claude CLI

Recorded on: Agent SDK 0.3.358, Claude CLI 2.1.358.

Tomo runs on the Agent SDK, which runs the Claude CLI it bundles. Much of what Tomo relies on is promised by no version range: the shape and order of stream frames, the files the CLI writes, the words of its errors, what it loads by itself, the shell it gives a tool call. This page lists those things, says which probe of the real CLI holds each, and says where Tomo's fakes of the SDK differ from it.

A belief about the CLI goes here, with a probe. A belief written into a fake holds only until the CLI changes, and the tests built on the fake keep passing after that.

## The probes

Each probe is a vitest file that runs the real bundled CLI through the real SDK `query()`. The model is a local stand-in for the Messages API (`FakeMessagesApi`, `tests/helpers/cli-probe.ts`) that holds every request until the test answers it.

The probes use no model, no network and no login:

- The CLI's env is built whole: a throwaway `HOME`, `CLAUDE_CONFIG_DIR` and `TMPDIR`, a fake API key, `ANTHROPIC_BASE_URL` pointing at the stand-in, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and `TZ=UTC`.
- `HTTP(S)_PROXY` also points at the stand-in, which records and refuses any connection meant for somewhere else. A probe fails if anything escaped.
- Every CLI is killed and every temp dir removed in `afterEach` (`closeProbes`). A child that outlives its test fails the test.
- Waits are bounded by a condition and give a clear message (`waitFor`). There are no sleeps.

`tests/helpers/cli-probe-tomo.ts` opens a session with the options Tomo really builds (`sdkOptions`) for an owner's or a group's session key.

| File | What it holds |
|---|---|
| `tests/cli-probe-session.test.ts` | The session file: where it is, the uuid Tomo sent is kept, record shapes and kinds, a steered message as `queued_command`. The window in which a killed CLI loses the turn: eager flush, which Tomo sets (the message in the file at init; tool records still on the timer); SIGTERM flushes; a resume after a SIGKILL. A new conversation killed before its first flush: what the retry reads, and the CLI refusing both a resume of it and a new conversation under its id. A resume of a missing conversation. The system prompt on resume (snapshot or not) |
| `tests/cli-probe-env.test.ts` | Each env name Tomo sets or removes is one the CLI reads. The credential and provider names in the binary, each decided in `CLI_CREDENTIAL_ENV`; a profile's, a group's and an API-key session's real CLI with a fake value for each in the daemon's environment. What `CLAUDE_CODE_DISABLE_FILE_MENTIONS`, `disableSkillShellExecution`, the spawn depth and the one-hour cache do, each against a control with Tomo's choice undone. That a task's turn with no text is re-prompted |
| `tests/cli-probe-cron.test.ts` | The CLI's own cron tools offered to no session; a job file left from before closed to a group's tools and shell, and never fired (finding 1, fixed) |
| `tests/cli-probe-loads.test.ts` | Instruction files the CLI loads for the owner and for a group, with Tomo's options; each one, and an import not there yet, put to the real group write policy; a group's real `Write` and `Edit` to them refused (finding 2, fixed). Built-in tools on init for both |
| `tests/cli-probe-shell.test.ts` | The owner's shell PATH (rm stand-in first, Tomo's strip), `TOMO_SESSION_KEY`. A group's shell under `sandbox-exec` (macOS); withheld where it cannot be sandboxed |
| `tests/cli-probe-errors.test.ts` | Prompt too long, organisation 429, a subscription's plain 429 and its usage limit (OAuth), invalid key, 529, 500, no credit: typed fields on the frame and result, retries, Tomo's classifiers (by type, and by the line), and each line added to the corpus |
| `tests/cli-probe-verify.test.ts` | The login check of `tomo init` and `/login`: no login, a used-up limit, a short 429, 529, 500, an expired token, each told apart (only the CLI's own "Not logged in" counts as no login) |
| `tests/cli-probe-context.test.ts` | After a turn that failed (the usage limit, also after a tool ran; 400, 500, a dropped connection, a stream cut mid-reply; prompt too long from the API and from the CLI itself; an interrupt; a kill at the request, with and without eager flush, and during a tool call), its prompt is in the next request exactly when the transcript has it on its active chain, in the same process and after a resume; not after `/compact`, a resume that finds nothing, or a resume further up (the left branch moved last in the file too); two calls side by side are no branch. The limit's rejection comes once, with the first failure, and `RejectedWindows` keeps its reset for each failure after. Notes carried by twenty failed turns are in the conversation once (`readContextView`, `PendingNotesQueue`) |
| `tests/cli-probe-frames.test.ts` | Subagent frames (`parent_tool_use_id`, `agent_id`, task frames). A background agent's report starting a turn the CLI runs by itself. `/compact`. Both interrupt wordings |
| `tests/cli-probe-auth.test.ts` | The binary Tomo resolves is the one the SDK spawns. `claude auth` help. The sign-in link the real `claude auth login` prints, read by the real `ClaudeLoginManager`, full and short |
| `tests/cli-fake-parity.test.ts` | One scenario through the real CLI and through each fake, with the known differences pinned |
| `tests/cli-prose-corpus.test.ts` | Every line in `tests/fixtures/cli-prose/` against the regexes Tomo reads CLI prose with, with the misses pinned |
| `tests/cli-contract-version.test.ts` | The bump check |

Recorded values are kept in `tests/fixtures/cli-contract.json`: the versions, the session record kinds, the built-in tools, and the CLI's fixed lines.

### Where they run

All of them run in `npm test`, so CI's `test` job will run them on Linux, on Node 24 and Node 26. They add about 15 s at 2 workers: 89 tests in 12 files, measured on an M-series Mac. Each file takes 1–5 s, the cron file about 8 s (its firing probe waits at least 5 s for nothing). That is well under the 60–90 s budget, so they need no job of their own.

Each platform's answer is asserted:

- **Platform-gated.** `tests/cli-probe-shell.test.ts` runs the group shell under `sandbox-exec` only where `sandboxRunsHere`. That call makes the macOS lane (`opencode-macos.yml`, which takes files that call `sandboxRunsHere`, with `TOMO_SANDBOX_TESTS=required`) run the file. An SDK bump changes `package.json` and `package-lock.json`, which triggers that lane.
- **Pretended on every host.** The withheld-shell case pretends `sandbox-exec` is missing, so Linux's answer is asserted on macOS too. The env, cron and loads probes were also run once with `sandbox-exec` pretended missing, and passed unchanged.

Nothing else is platform-gated.

**Run only on macOS (arm64), Node 24.24.** Nothing here has run on Linux or on Node 26 yet. They are not run in CI until the branch is pushed. Read for Linux, these could differ, and the first Linux CI run is their check:

- **The `rm` stand-in.** The owner-shell probe asserts that the CLI's `rm-guard` folder comes first on PATH. Whether the CLI puts it there on Linux too, the binary does not show.
- **A different binary.** `tests/helpers/cli-binary.ts` reads the binary `resolveClaudeExecutable` finds, which on Linux is `claude-agent-sdk-linux-*`. Its env-name table is expected to be the same build's, but only the darwin-arm64 one was read: the platform packages are optional dependencies, and only this host's is installed.
- **Sign-in.** The sign-in probe gives the CLI a `BROWSER` script under `/bin/sh`. A CLI on Linux may open the link another way.
- **Timing.** On a slower runner the flush races (findings 3, 4) are rerun up to five times. The eager-flush probes read the file as init arrives with no rerun: the message was there in 25 runs out of 25 here. Every other wait is bounded by a condition.

No probe depends on the rest of the reviewed list:

- **Paths.** Probe dirs live under the test home inside the checkout, resolved with `realpathSync.native`, and the session dir is computed from the real path. No `/private` symlink and no case-insensitive match is relied on.
- **Node.** No experimental API: `node:sqlite` is loaded only by `src/db/sqlite.ts`, which no probe reaches. The reset-time check uses `Intl` with full ICU, present in Node 24 and 26.

**A run from inside a Claude Code session's scratchpad differs.** A CLI whose cwd or config dir is under that session's scratchpad (`/private/tmp/claude-<uid>/s/<id>/scratchpad/…`) loads no `CLAUDE.md` and puts no `rm-guard` on PATH. The loads and shell probes then fail. Other `/tmp` paths load normally, and the cause is not known. A copy of the tree at another path, with another `TMPDIR`, passes every probe.

### The bump check

`tests/cli-contract-version.test.ts` fails when the installed SDK's `version` or `claudeCodeVersion` differs from `tests/fixtures/cli-contract.json`. It also fails when the "Recorded on" line above differs.

Its message says what to do:

1. Run the probes and read each failure as a change in what Tomo relies on.
2. Go through the rows below marked "not probed", and run the manual probes.
3. Fix Tomo or the fake, never only the expectation.
4. Then record the new versions.

`tests/agent-sdk-pin.test.ts` keeps the version exact, so the check fires on every bump and on nothing else.

### Seen to fail

Each probe was made to fail once:

- **Record kinds and built-in tools:** with the fixture empty.
- **Owner loads:** a missing `sub/.claude/CLAUDE.md` in the expectation. The write-policy check, asked of the real policy, found the imported file (finding 2). Fixed: with the imports left out of the policy, the policy check and the group's real `Write`, `Edit` and create probe each failed.
- **Cron:** while open, `CronDelete` added to `BARRED_TURN_TOOLS` failed the pinned deletion. Fixed: the read deny removed, `CronList` taken off the disallowed list, and `CLAUDE_CODE_DISABLE_CRON` dropped, each failed the probe. The firing probe first passed with the variable dropped: the control's CLI, still running, held the workspace's job lock, so the second CLI fired nothing either way; it now kills the control and frees the lock first.
- **Env and settings:** the credential table's removal undone in `buildSdkEnv` and `subscriptionProfileEnv` (the inventory, the three credential probes and every case of `cli-credential-env` failed); `ANTHROPIC_UNIX_SOCKET` out of the table (the socket probe failed on the CLI's own request to the socket); the table taken out of `/login`, its check, the usage refresh, a profile's usage read and `tomo login --profile` (each entry point's test failed); `CLAUDE_CODE_DISABLE_FILE_MENTIONS` renamed; `disableSkillShellExecution` dropped; the spawn depth dropped. Each failed its test.
- **SIGTERM flush:** with SIGKILL instead. It lost the turn three runs out of three.
- **Withheld shell:** without the pretence, it printed `SHELL-RAN`.
- **Usage-limit reset:** with an `Etc/GMT±n` zone, which Tomo does not read.
- **529:** expecting `overloaded`.
- **Retry count:** expecting 9 retries in Tomo's session.
- **Error class:** each production change undone (the plan mark, the transient branch, the wider `isAgentErrorResponse`, the memory check's typed read and regex): the probe, corpus and unit tests on it failed.
- **Compaction signal:** the wrong shape.
- **Interrupt:** the wrong wording.
- **Steer:** reading the request before the message was taken.
- **Login link:** asserting the code prompt before it was printed.
- **Fake parity:** each of the three `KNOWN` flags flipped: the test reading it failed, the agent-mocks one included. Then changes to what is compared: scripted-sdk sending `cancelled` after an error result; scripted-sdk writing the message before init whatever its env says; scripted-sdk resuming a conversation it never wrote. Each failed its test.
- **Eager flush in Tomo's env:** with `CLAUDE_CODE_EAGER_FLUSH` taken out of `ALWAYS_ON_SDK_ENV`, the session probe's pin failed.
- **Retry of an unwritten conversation:** with the manager's `nothingToResume` check turned off, the harness tests for it (`turn-dispatch-faults` "… killed before it wrote the message down", `turn-dispatch-steer` "… whose CLI died before writing either down") failed: the retry resumed, the fake refused, the turn failed.
- **Corpus:** one pinned miss removed.
- **Failed turns and the next request:** `readContextView` with its branch check undone, and with calls side by side taken for a branch: the branch probe and the side-by-side probe failed.
- **Bump check:** the fixture at `0.3.357`.

## Findings

Ranked by severity × likelihood. Each is pinned by a helper (`PINNED` or `KNOWN` or `MISSES` in its file), so a fix flips the pin and its test then says so.

1. **Fixed: the owner's durable CLI cron job was readable and deletable by a group.** The rule that holds now: no session (the owner's, a group's, a sub-session's, a space's) is offered `CronCreate`, `CronList` or `CronDelete`; they are disallowed with `ScheduleWakeup` (`CLI_SCHEDULER_TOOLS` in `sdk-options.ts`), and `schedule_create` is the scheduler. A `.claude/scheduled_tasks.json` an older Tomo left in the workspace is kept as it is, and no group reads it: the group path policy denies it to the file tools and to the sandboxed shell (`fixedDenyDirs` in `group-fs-policy.ts`), and the denial text names it. No CLI runs a job in it: `CLAUDE_CODE_DISABLE_CRON=1` is on every CLI (`ALWAYS_ON_SDK_ENV`, row 129).
   - What was found: the owner's `CronCreate` with `durable: true` wrote the job, prompt included, to that file; a group's own session listed it with `CronList`, read it with `Read` or `cat`, and removed it with `CronDelete`, which rewrote the file inside a `.claude` folder groups may not write, because the write was the tool's and not the sandbox's. A barred group turn's `CronCreate` was already refused (`BARRED_TURN_TOOLS`).
   - Found while fixing it: disallowing the tools does not stop the jobs. A CLI with all three disallowed still ran a job it found in the file, about 1 s after its first turn's result, in the owner's, a group's and a sub-session's session (not in a space's): the job's prompt, the owner's words, started a turn in a group's CLI. `CLAUDE_CODE_DISABLE_CRON=1` stops it, and the probe holds both sides.
   - Probed in `tests/cli-probe-cron.test.ts`, with the real CLI: each of the four session kinds is offered none of the three tools and `ToolSearch` loads none; the owner's `CronCreate` is no tool and writes nothing; a job file written by hand, as an old one would be, is closed to a group's `CronList`, `Read`, `Grep` and shell (`cat`, under sandbox-exec on macOS, withheld on Linux), its `CronDelete` is no tool and the file keeps the job, and the owner still reads it (the control); the job does not fire in a group's session, where with the variable unset it fires (the control, timed, and the negative waits five times as long, at least 5 s). When a job in the file fires, measured: at the first minute its cron matches after `createdAt`, plus an offset taken from its id (up to tens of seconds past the minute), or, if that moment has passed, on the scheduler's first check once the session is idle, about 1 s after the turn's result. The probe's job is dated ten minutes back so it is always overdue and fires 1 s after the result whatever second the test starts; a job dated a minute back made the control take 1–20 s by the clock, and the negative overran the timeout. `tests/group-sandbox.test.ts` runs the same read under a real sandbox-exec.
   - Pins, each `false` now and `true` while the finding was open: `ownerDurableJobWritten`, `groupReadsOwnersJob`, `groupDeletesOwnersJob` in the cron probe, `cronToolsOffered` in `tests/cli-probe-loads.test.ts`.
2. **Fixed: a group could write a file the owner's CLAUDE.md imports.** The CLI loads a file an instruction file names with `@` (`@imported.md` in the workspace's `CLAUDE.md`) into the owner's prompt as instructions. The rule that holds now: no sandboxed group writes an owner's instruction file or anything one imports, there yet or not, transitively. `ownerInstructions` (`src/agent/owner-instructions.ts`) finds them on disk, and the group path policy denies them to the file tools and to the sandboxed shell (`writeDenyFiles`, so the folders above one cannot be moved either; an imported folder cannot be removed and replaced by a file). The memory store and `upsert_person` refuse a group's write to one, finding the workspace as configured. No group can add to the set: none writes a file named as an instruction file anywhere (the shell and file tools by name; the memory store by name, folded as the disk folds it; a people record never takes a name the disk serves as one, such as `agentſ.md`), so a folder a group made holds one only by the owner's hand, and every folder is walked. The walk is kept for 10 s per workspace, and the daemon takes the first at start. Up to 4,000 folders and 50,000 entries it runs synchronously, reading each folder a batch at a time (50 to 75 ms warm at 3,000 folders, the longest the event loop is held; about 120 ms for the 4,000 folders a larger workspace's first look reads before it moves on); past either it runs in the background, each folder listed a batch at a time off the event loop (about 2 s for 55,000 folders, the loop held at most about 3 ms; about 2 s for a folder of a million files, the loop held at most about 20 ms), and the set last found stands meanwhile. So folders made in bulk cost freshness, not tools. Between walks, every call that asks what a group may not write reads again what the instruction files already found import, transitively, with the same tokens and bounds: an import the owner adds to one of them is refused at the next call, with no walk and whatever a walk in flight; it stats each file it reads and reads again only one whose inode, size, mode, modification or change time moved (about 0.13 ms for 5 instruction files and 60 imports, against about 6 ms to read them all). What waits for a walk (up to 10 s, or one background walk more) is a new instruction file, in a folder where none was, and an import the owner removed, which is refused meanwhile. Between walks the set only grows: a file found that cannot be read now (`EACCES`) keeps what it imported until the next walk, which reads it as the CLI does; any other read error makes the set untellable. A set that cannot be told (before the first background walk of a run ends, past 1,000,000 folders, a background walk longer than 120 s, more than 2,000 files to read for imports, a read error, never the files found before it) withholds the shell and the file tools, both say why, and the owner is told once per cause per run, in their own chat, with the folders under the workspace where most was listed when the cause is size or time (`notices:groupTools.*`). A full-access or `unsandboxed` group is unchanged.
   - What the CLI loads, measured with the probes: `CLAUDE.md`, `.claude/CLAUDE.md` and `.claude/rules/**.md` in the workspace and every folder above it at the start, and in a subfolder (`node_modules` too, not through a link) once a file there is read; never `CLAUDE.local.md` or `AGENTS.md` with Tomo's options.
   - What the CLI takes as an import, measured on 39 Markdown forms (`tests/helpers/markdown-imports.ts`): it reads the rendered Markdown, not the raw lines. Loaded: `@x.md` at a line's start or after a space, and also inside emphasis (`**@x.md**`, `_@x.md_`, `*@x.md*`), a quote (`>@x.md`, `>>@x.md`, `> >@x.md`), a list item, a table cell, a heading, after inline HTML (`line<br>@x.md`), as a link's text (`[@x.md](http://x)`), with a `#fragment`, and with trailing `,` `.` `:` `;` `!` `?` dropped; a token ends at its first backslash (`line @x.md\` as a hard break, `\*@x.md\*`, `| @x.md\| |`, `@x.md\|y.md` and `@x.md\#y.md` load `x.md`). Not loaded: inside code, `~~@x.md~~`, `(@x.md)`, in quotes, `<@x.md>`, `{@x.md}`, after a letter (`text@x.md`, `a@b@x.md`), as a link's target, escaped (`\@x.md`). A relative import resolves from where the importing file really lies: a `CLAUDE.md` that is a link to `shared/real.md` loads `shared/rel.md` for `@rel.md`. Any text file (`.txt`, `.json`, no extension), four hops deep. An import outside the workspace (absolute, `~/`, from the folder above's `CLAUDE.md`, or a link leading out) was not loaded: the CLI keeps such imports for an approval (`hasClaudeMdExternalIncludesApproved` in its config), which the owner's own CLI config may hold.
   - What Tomo finds is a superset, since a deny that over-matches only refuses more: `@` after any character and in code, each token whole and cut at every Markdown mark (`*_~[]()<>` backtick, quotes, `,;:!?{}|`, backslash; an escaped space is kept whole as well), resolved from both the link's folder and its target's, both `.local` names, outside paths, ten hops. A token no path can be (longer than 1,023 bytes, or a part longer than 255) is dropped: the CLI cannot open it, and the shell's deny could not name it. `tests/cli-probe-loads.test.ts` holds it as a property: everything the real CLI loaded from the 39 forms, and from a linked `CLAUDE.md`, is in Tomo's set and refused to a group.
   - Not covered: a `CLAUDE.md` inside a folder tools fill in bulk (`node_modules`, `.venv`, `venv`, `site-packages`, `__pycache__` and the caches listed in `NOT_WALKED`; not walked, for their size: no group can put one there, since none writes an instruction file anywhere, but an owner's install could), what an `.mcp.json` server runs, and a shell a group started before the owner added an import (it keeps the profile it began with until it exits; one started after it is refused it at once).
   - Probed in `tests/cli-probe-loads.test.ts`: the real CLI's load list for the owner, each file and an import not there yet put to the real policy, and a group's own session's real `Write` and `Edit` of the import, and `Write` of the missing one, refused, with a file nothing imports as the control; the Markdown forms and the linked `CLAUDE.md` above. `tests/group-workspace-loads.test.ts` runs the file tools and the shell under a real sandbox-exec (written, appended, moved onto, linked, copied, removed, made, its folder moved, a linked import's target by either name, a linked workspace's real parents, the reason given when the set cannot be told, an import added to a known `CLAUDE.md` refused by the next file tool call and the next shell with no walk, transitively, and one made unreadable keeping its imports until the walk); `tests/owner-instructions-background.test.ts` the same while a background walk is in flight, and a read error between walks; `tests/memory-group-folder.test.ts` (memory/ a link too) and `tests/people-mcp-tools.test.ts` the two tools.
   - Pin: `PINNED.groupWritesImportedFile` in `tests/cli-probe-loads.test.ts`, `false` now and `true` while the finding was open.
3. **Fixed: a new conversation whose CLI died before its first flush failed its retry.** `linkAtInit` (`session-link-store.ts`) stores a new conversation's planned id at `init` when its file exists. Without eager flush the real CLI's file then holds only an `api-request-route` line (finding 4). A CLI killed in that window left a file with no conversation in it; R1's retry resumed the stored link, the CLI ended at once with "No conversation found" (`resume_target_not_found`), and `classifyAttemptError` took that, on the retry, as an error result: the turn failed and the owner saw an error.
   - The rule that holds now: the R1 retry of a new conversation's FIRST turn (the key's link is the id the dead session was planned with, and the session has no result yet) asks, once the dead CLI has exited or the bounded wait for it (`IDLE_REAP_CLOSE_WAIT_MS`) ran out, whether the CLI wrote the conversation down (`SessionLinkStore.nothingToResume`, `transcriptHoldsConversation`). Only on evidence: the file is missing (ENOENT), or it reads whole with every line parsed as the CLI's bookkeeping (`api-request-route`, `api-request*`, `queue-operation`, `atis-latch`, `last-prompt`: the kinds the CLI was seen to refuse a file of; any other kind, an `attachment` alone included, it resumes, so a kind Tomo does not know counts as a conversation). Then the link is dropped, as for a conversation the CLI reports missing, and the retry starts a new conversation under a new id, carrying the same message once, with the retry note when the dead attempt started a tool call. A file that cannot be read, or holds a line that does not parse, is not taken for empty: the retry resumes it, as before.
   - Only the first turn: it has no history a fresh start could lose, and its link was stored at `init` because Tomo saw the file where it looks. A session with a result always resumes by id, as before, and the CLI finds its own file wherever it is (a file Tomo looks for in the wrong place, from an inherited config dir or a volume renamed since startup, cannot drop a conversation's history). A CLI still writing when the bounded wait ran out can only leave a stray file under the old id.
   - A new id, not the planned one: the CLI refuses to start a new conversation under an id whose file exists (it exits with code 1 before init).
   - With eager flush (finding 4) the message is in the file at init, so on this CLI the window is closed for a turn's first message; the check stays for a CLI that writes later, a torn write, or a kill before eager flush's write.
   - Probed in `tests/cli-probe-session.test.ts`, without eager flush: a planned id, the request held, `existsSync` true at init with no conversation record in the file, SIGKILL, `transcriptHoldsConversation` "no", a resume ending `resume_target_not_found` (and Tomo's classifier given that very result: a first attempt `session-error`, the retry `error-result`), the CLI exiting with code 1 when started under the same id, and a new conversation under a new id answering with the message once. The kill races the CLI's flush timer, so a run the flush won is run again, up to five times. With eager flush: killed at init, the file holds the conversation and a resume of it runs. And which files the CLI resumes: a real turn's bookkeeping records alone are refused, its attachments alone or one `date` attachment are resumed, and `transcriptHoldsConversation` says the same of each.
   - In the turn harness: scripted-sdk now refuses a resume of a conversation it never wrote, and writes the message only at the next model frame without eager flush (Fake parity, below). `turn-dispatch-faults` and `turn-dispatch-steer` hold the retry starting a new conversation, an unreadable file resumed, a later turn resumed when its file is not where Tomo looks, and a folded steer then run once on its own.
   - F18 in `docs/turn-dispatch-invariants.md`, under the findings fixed.
4. **Narrowed: what the CLI last wrote is lost if it is SIGKILLed within a fraction of a second.** The session file is written on a flush timer. Without eager flush, at `init` the file exists but the turn's message is not in it: on a new conversation it held one `api-request-route` line and nothing else. A SIGTERM writes everything out before exit (probed). A SIGKILL inside the window loses the whole of it: the prompt, a `tool_use`, its result.
   - Tomo now sets `CLAUDE_CODE_EAGER_FLUSH=1` on every CLI (`ALWAYS_ON_SDK_ENV`). With it the turn's message, and the bookkeeping lines before it, are in the file when init is read (25 runs of 25), and a CLI killed at init leaves a conversation a resume runs. It does not cover tool calls and results: with eager flush, a tool call's `assistant` record was not in the file while the call ran (three runs of three, and the probe), so a kill there still loses it. That part of the finding stands.
   - What it costs, measured against the stand-in, three tool turns each way: the same frames in the same order, the same request sent to the model, the same record kinds in the final file, and the same time from send to result (131–140 ms either way). Nothing seen changed but when the first lines are written.
   - Measured without eager flush: six runs, on an M-series Mac, against a stand-in that holds the request. The first request reached the stand-in 5–13 ms after `init`; the turn's message reached the file 87–91 ms after that. The probes never assert that number: it is a timer in the CLI, which a release, a busy machine or a slow disk can move, and no code may wait for it.
   - Reach now: a tool call or its result, or a later turn's records other than its message, lost to a SIGKILL (the SDK's close past its grace, the OOM killer, a crash of the machine) within that window. Tomo copes: the retry resends the prompt with a note of the calls it saw on the stream (Q2), and the retry note comes from stream frames, not from the file.
   - Severity low, likelihood low.
   - Pins: `PINNED.eagerFlushInTomoEnv` (true now: every session's env sets it) and the eager-flush probes in the session file; the parity test compares the file at init with and without it.
5. **Fixed: every 429 was classed as a usage limit, on an API key and on a subscription alike.** `classifyTurnError` took the typed `rate_limit` kind as a usage limit, so the owner notice and the usage-limit wake treated a per-minute or concurrency limit as a plan limit, with guessed delays. The rule that holds now: a usage limit is the plan's by evidence, the CLI's own mark (`api_error: "usage_limit_reached"`, read into `planLimit` on the error signal and the turn's `SdkResultError`) or a rejected `rate_limit_event` naming a reset still ahead (`limitResetsAt`), with the plan's limit line as the fallback (`isUsageLimitError`). A `rate_limit` kind with none of them is `transient`, as an overload or a server error is: the CLI has already retried it (10 tries by default, honouring `retry-after`, `system/api_retry` frames), so Tomo does not retry the turn; an addressed group gets one wake 10 minutes later through the usage-limit wake, and none for that wake's own transient failure, and the owner notice says whether a wake is coming. Probed in `tests/cli-probe-errors.test.ts`:
   - An organisation's 429 under an API key: `error: "rate_limit"`, no `api_error`, classed `transient`.
   - A plain 429 on a subscription (OAuth, no `anthropic-ratelimit-unified-*` headers): `error: "rate_limit"`, no `api_error`, and the CLI's own words "API Error: Server is temporarily limiting requests (not your usage limit)" on `api_error_params.own_words` and in the line, classed `transient`. It also sends a `rate_limit_event` with `status: "rejected"` and no window or reset; Tomo's failover reads only a rejected `five_hour` or `seven_day` event, so that does not move the account, and with no reset it marks no plan limit.
   - The CLI marks a plan limit itself: `api_error: "usage_limit_reached"` on the frame and the result, with a rejected `rate_limit_event` naming its window. Classed `usage-limit` by the mark alone, with the line emptied.
   - The CLI exposes no retry-after or reset on a short 429's frame or result: `retry_delay_ms` on the retry frames is all there is, and the CLI spends it itself.
6. **The CLI re-prompts a task's turn that ends with no text, and nothing turns it off.** A task's turn that ends with no visible text is answered by the CLI with "Your previous response had no visible output. Please continue and produce a user-visible response." The CLI reads no `CLAUDE_CODE_SILENT_TURN_REMINDER`; the names it does read, `CLAUDE_CODE_SILENT_TURN_REMINDER_TURNS`, `_SECONDS` and `_TEXT`, do not stop the re-prompt (`_TURNS=0`, `_SECONDS=0`, `_TEXT=""`, each probed). Tomo sets none of them.
   - How Tomo handles it: the re-prompt costs the task one more model call. Its answer goes nowhere by itself: a task's text is never delivered (`suppressDelivery`; the task prompt says plain text reaches no one, only the `task_*` tools do). The turn's last text is kept, and used only when the owner wrote to the task and it answered through no tool: then it goes out once as the task's answer (`answerUnanswered`, `subsessions/service.ts`). The re-prompt may still move the model to call `task_reply`; that note goes through the main session, which decides whether the owner hears it (`ownerMessages: "via-main"`).
   - Severity low, likelihood medium.
   - Pins: `PINNED.taskGetsSilentTurnReminder` and `PINNED.unreadNames` (empty: every name Tomo sets is one the CLI reads) in `tests/cli-probe-env.test.ts`; `tests/sdk-options.test.ts` checks no session sets a silent-turn name.
7. **Fixed: a subscription profile's CLI inherited credential and provider names nobody had decided.** The rule that holds now: every credential-like name the CLI reads is decided once, in `CLI_CREDENTIAL_ENV` (`src/agent/cli-credential-env.ts`), with why. `every`: no session's CLI inherits it, of any kind and on any account, nor a helper's (force summarizer, memory check), nor a usage read, nor a login the daemon starts (`/login` and its check, `tomo login --profile`). `profile`: a profile's CLI does not, a session on the default login does (these choose the CLI's account, login or provider). `pass`: every child does. Tomo's own ways in stay as documented: the CLI's login, one per profile, and the API key `auth` resolves, which `buildSdkEnv` sets after the table has removed every inherited one.
   - What was found: `subscriptionProfileEnv` removed 27 names; twelve credential-like names the CLI reads were left to every CLI, a profile's included: `ANTHROPIC_ENVIRONMENT_KEY`, `ANTHROPIC_IDENTITY_TOKEN` and `_FILE`, `CLAUDE_API_KEY`, `CLAUDE_CODE_API_BASE_URL`, `CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL`, `CLAUDE_CODE_SESSIONS_OAUTH_TOKEN`, `CLAUDE_CODE_SESSION_IDENTITY_TOKEN`, `CLAUDE_CODE_USE_CCR_V2`, `CLAUDE_SESSION_IDENTITY_TOKEN_FILE`, `CLAUDE_CODE_USE_GATEWAY` and `_GATEWAY_AUTH`. A wider scan (tokens, secrets, key helpers, client certificates, sign-in URLs, proxies, account and organization ids, file descriptors) found 27 more, none removed either.
   - What each does, by probe of CLI 2.1.358 against the stand-in, each name alone with a fake value, under an OAuth login, an API key and no login, with nonessential traffic on and off and a `get_usage` control request: none of the twelve moved a request, changed its auth header, or turned "Not logged in" into a login. They act with a companion: the identity token with `ANTHROPIC_FEDERATION_RULE_ID` and an organization signs in by OIDC federation (a token exchange at `<base>/v1/oauth/token`); the gateway switches with `ANTHROPIC_BASE_URL`. Of the 27 more, a file-descriptor name with no such descriptor open (`CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR`, `CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR`) and an unapproved `CLAUDE_CODE_CUSTOM_OAUTH_URL` end the CLI at start; an inherited `CLAUDE_CODE_REMOTE_SESSION_ID` (removed from profiles only before) puts another session's id on every request of the owner's (`x-claude-remote-session-id`). A provider's credentials (`AWS_BEARER_TOKEN_BEDROCK`, `ANTHROPIC_FOUNDRY_API_KEY`) are read only under its `CLAUDE_CODE_USE_…` switch, and then win over the login.
   - A review found what that scan could not see. `ANTHROPIC_UNIX_SOCKET` set to a local HTTP server's socket: a profile's session, and one on the default login, sent no request to the API it was given and each model call to the socket, with the login as the bearer (`CLAUDE_CODE_RUNNER_MODEL_SOCKET` is the same kind). The scan missed names two ways: by spelling (sockets, URLs, credential files, background-session auth, refresh hand-offs, OAuth client ids, session, account and organization ids), and by where a name ends in the binary, glued to a word or a lower-case letter (`CLAUDE_CODE_MEMORY_API_TOKENArgument…`, `ANTHROPIC_SESSION_IDhandleItem`). `CLAUDE_CODE_USER_DELEGATED_SESSION_DIRECT_API=1` ends the CLI at start. The name the CLI reads for a first-party base URL is `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL`, with the underscore.
   - Decided: `every` for the API keys other than the one `auth` sets, the API and sign-in hosts and the gateway (no session keeps `ANTHROPIC_BASE_URL`), and the hand-offs from a Claude session, runner or launcher the daemon may have been started from (remote-session tokens and ids, identity and ingress token files, host auth, account and organization ids, descriptors), the local model sockets, the hosts and tokens of the CLI's side services (remote control, artifacts, feature flags, memory, plugins, the model list, runners), which no session uses and whose answers steer the CLI, and a runner's or cloud session's own names (`CCR_…`, `SELF_HOSTED_RUNNER_…`). `profile` for the federation names, so they go with `ANTHROPIC_FEDERATION_RULE_ID`. `pass` for transport (proxies, the proxy-auth helper switch, client certificate, key passphrase, certificate store), names scoped to a provider whose switch a profile never gets (its base URL, keys, `CLAUDE_CODE_SKIP_…_AUTH`), and feature switches. `CLAUDE_CODE_PROXY_AUTHENTICATE` is `every`: it is read beside a cloud session's upstream proxy, and nothing shows it is the owner's. None is a documented setup (docs/configuration.md); none of these decisions changes one.
   - Probed in `tests/cli-probe-env.test.ts`, with the real CLI and a fake value for each name in the daemon's environment: a profile's session signs in with its own login only, calls the stand-in, sends no fake value in any header, and its shell (`env`) sees none; a group's session on the default login the same, for the `every` names; the owner's API key from `config.json` is the key sent; with `ANTHROPIC_UNIX_SOCKET` inherited, a profile's session calls the stand-in and nothing reaches the socket (with the name out of the table, the CLI posts `/v1/messages` to the socket with the login). Undone, the CLI never reaches the model: it ends at start on the inherited descriptors and sign-in URL. `tests/cli-credential-env.test.ts` holds every child Tomo builds an env for, name by name; `/login`, its check, the usage refresh, a profile's usage read and `tomo login --profile` are each tested through their own entry point, with a stand-in CLI that records its environment.
   - An OpenCode session's shell (`opencodeShellEnv`) leaves out the same `every` names, so it holds what the owner's Claude shell holds (`tests/opencode-owner-session.test.ts`). Found on the way: the test machine's own environment carried `CLAUDE_CODE_MESSAGING_TOKEN`, which every session's CLI and shell had inherited.
   - A new credential name in the binary fails the inventory test until it is placed in the table (`cliCredentialEnvNames`, its list `credentialEnv` in `tests/fixtures/cli-contract.json`). A name ends before anything that is not an upper-case letter, digit or `_`, before an upper-case word that goes on in lower case, or before the first word of a known name (`ANTHROPIC_`, `CLAUDE_`, `CCR_`, `NODE_`, `GIT_` and others in `NEXT_NAME`). `tests/cli-binary-names.test.ts` pins the cutting on a made-up string with each awkward case. Each platform's build orders its strings its own way, so the same rule can cut a name out of one build and not another (in linux-x64, `CLAUDE_CODE_MEMORY_API_TOKEN` and `CLAUDE_CODE_SLACK_TAG_TOKEN` are glued to `SQLITE_…` and `VAULT_…`; darwin-arm64 finds them, linux-x64 does not, and nothing else differs). `credentialEnv` is every build's names at once: a name this build's scan finds must be in it and in the table, and a name in it the scan misses fails as gone only when the binary holds no trace of it (`occursIn`, which does not look at what follows). The check of the SDK's credential list reads `sdk.mjs`, the same file on every platform. Not seen: a name glued to an upper-case word not on that list, as `SELF_HOSTED_RUNNER_SESSION_IDENTITY_TOKEN` is to `_CLAUDE_…`, and a name with no credential shape; the table lists the ones found by reading the binary and the SDK's other lists (`CLAUDE_CODE_MARL_SORREL`, `VOICE_STREAM_BASE_URL`). A second source holds the table too: the SDK's own list of the CLI's credential names (an esbuild export block in `sdk.mjs`, found by its member `CLAUDE_CODE_OAUTH_TOKEN`; a bundle without it fails the test). Each name there is in the table, unless it is a cloud provider's own, a duration (`_MS`), or reviewed as no credential (`SDK_LISTED_NOT_A_CREDENTIAL`, with why). It found 15 more: the staging and local sign-in switches (`USE_STAGING_OAUTH`, `USE_LOCAL_OAUTH`), `ENVIRONMENT_SERVICE_KEY`, `MCP_CLIENT_SECRET` (Tomo signs in to MCP servers itself, `src/mcp/oauth.ts`), launcher and host switches, the runner's model betas, and the plan names (`CLAUDE_CODE_SUBSCRIPTION_TYPE`, `CLAUDE_CODE_RATE_LIMIT_TIER`) and federation cache folder, which are `profile`. `CLAUDE_CODE_EXTRA_BODY` and `CLAUDE_CODE_EXTRA_METADATA` add fields to every request sent with the login, and are `every`. `CLAUDE_CODE_OAUTH_TOKEN_FD` and `_FILE_DESCRIPTOR` are `every`, as the API-key descriptors: no child Tomo spawns has a descriptor open for them (the SDK passes none), and an inherited one ends the CLI at start with EBADF.
   - Not covered: the SDK's list of the CLI's endpoint names is not checked (only its credential list); a cloud provider's own names (`AWS_*`, `GOOGLE_*`, `AZURE_*`) are not listed one by one; the default login's sessions keep the `profile` names (an inherited `CLAUDE_CODE_OAUTH_TOKEN` or `CLAUDE_CODE_USE_BEDROCK` still chooses their account or provider; the owner decides whether they should); `tomo login` without a profile runs in the owner's terminal, with that terminal's environment.
8. **Fixed: `isAgentErrorResponse` missed seven real lines.** It did not match `API Error: Request rejected (429) · …` or `API Error: Server is temporarily limiting requests (not your usage limit) · …`, nor `You've hit your 5-hour limit · resets …`, `… usage limit`, `… monthly spend limit` or `… weekly limit …`. It now reads both 429 forms and every plan-limit line `isUsageLimitError` reads.
   - Reach: only a response with no blocks carrying one (LiveSessionManager's fallbacks), where no typed frame exists. The turn's own frame goes through the typed `error` path.
   - `MISSES.agentErrorResponse` in `tests/cli-prose-corpus.test.ts` is empty; the errors probe asserts each captured line is read.
9. **Fixed: the memory check's `PROVIDER` regex missed the subscription's limit line.** `src/memory/verify-session.ts` did not match `You've hit your 5-hour limit · …`, so such a failure was reported as `error` and not `provider`. A result is now provider trouble first by its typed fields (`api_error: "usage_limit_reached"`, `api_error_status` 429 or 5xx), then by the regex, which reads the plan-limit line, the subscription's plain 429 line and an `API Error: 5xx` line.
   - Tested in `tests/memory-verify-session.test.ts`: every `usage-limit` and `api-error` corpus line, and a result typed as one whatever its words.
10. **A 529 ends in a frame of kind `server_error`, never `overloaded`.** The retry frames say `overloaded`, and the API's own type is on `api_error_type: "overloaded_error"`. Tomo classes `server_error`, `overloaded` and a 5xx line alike as `transient` (an addressed group's one later wake, the owner notice's transient wording, a task's failure hint that resuming later should work), so the kind on the frame changes nothing. scripted-sdk scripts `overloaded`, which this CLI does not send on a frame. Benign.

## Fake parity

The scenarios were run through the real CLI, through `tests/helpers/scripted-sdk.ts` (the turn harness) and through `tests/helpers/agent-mocks.ts` (the agent suites) by `tests/cli-fake-parity.test.ts`:

- **The same:** for a text turn and a tool turn, scripted-sdk's frames match the real CLI's, in kind, order and stamps (init and lifecycle included). Its API-error frame and `success`/`is_error` result match. Agent-mocks' assistant text and result match.
- **What it catches:** a change in the kind, order or stamps of any frame either side sends in these scenarios, the frames after an error result included (the fake's are read until it has nothing more to send: what a step sends, it sends at once). The file at init, with eager flush and without: the real CLI's and the fake's both hold the message with it and not without it (read as init arrives: once with eager flush, rerun up to five times without it if the flush timer won). A resume of a conversation never written: one unstamped `error_during_execution` result with zero turns, the same errors and `startup_failure_reason`, no init and no lifecycle frame, on both. It does not catch a difference in a scenario it does not run: a resume that works, subagents, compaction and steering are compared only by the probes of their own.
- **Fixed:** scripted-sdk wrote the message before init whatever its env, and resumed any conversation. It now reads `CLAUDE_CODE_EAGER_FLUSH` from its env (the turn harness passes it, as `sdkOptions` sets it; `createTurnHarness({ eagerFlush: false })` leaves it out): with it, the message before init, as the real CLI; without it, at the turn's next model frame (the real CLI's timer, about 90 ms after the request, modelled as the next frame; a SIGTERM close writes it out too). It refuses to resume a conversation whose file holds only the CLI's bookkeeping, as the real CLI does. With the refusal in place and eager flush left out of every harness test, one of the tests that rested on the fake's writing failed: "two chat steers batched into a promoted steer's turn: both merged into its retry", which holds only when the batch was written by init; its variant without eager flush (each steer then runs once on its own) is a test of its own. The rest held: their scripts reach a model frame before the CLI dies, or their retry now starts a new conversation.

| Difference (pinned in `KNOWN`) | Tests that rest on the fake's version |
|---|---|
| scripted-sdk sends no `command_lifecycle` after a turn that ended on an error result; the real CLI sends `cancelled` | `turn-dispatch-faults`, `turn-dispatch-model` (scripts with `apiError`) |
| scripted-sdk's interrupt during a tool call sends no tool_result for the call and says `[Request interrupted by user]`; the real CLI sends the result (a rejection text) and `[Request interrupted by user for tool use]` | `turn-dispatch-cancel`, `-gates`, `-interleavings`, `-steer` (interrupts); `web-session-tools` reads both wordings |
| agent-mocks has no `system/init`, no `command_lifecycle`, a constant session id, and no stamps unless `stampUserUuids` | The 156 agent suites that use it. Anything about turn attribution, Stop on a queued message or links at init belongs in the turn harness, not there |

## Text Tomo parses

The regexes on CLI prose, each with its corpus file in `tests/fixtures/cli-prose/` and the typed field to move to. The error class (`classifyTurnError`) and the memory check read the typed fields first; the regexes are their fallback.

| Regex (where) | Corpus | Typed alternative on this CLI |
|---|---|---|
| `isUsageLimitError`, `classifyTurnError` usage branch (`api-errors.ts`) | `usage-limit.txt` | `api_error: "usage_limit_reached"` on the frame and result, with `api_error_params.limit_kind`; a `rate_limit_event` with `status: "rejected"`, `rateLimitType`, `resetsAt`. Read first (`planLimit`, `limitResetsAt`) |
| `classifyTurnError` transient branch (`api-errors.ts`) | `api-error.txt` | `error: "rate_limit"` without the plan mark, `"overloaded"`, `"server_error"` on the frame. Read first |
| `RESET_RE` (`usage-limit-reset.ts`) | `usage-limit.txt` | `rate_limit_event.rate_limit_info.resetsAt`, also in `api_error_params.rate_limit_info` (Tomo already prefers it) |
| auth branch of `classifyTurnError`, `needsClaudeLogin`, `isNotLoggedIn` | `auth.txt` | `error: "authentication_failed"`, `api_error_status: 401`, `api_error_type: "authentication_error"` |
| `isContextOverflowError` | `prompt-too-long.txt` | `terminal_reason: "prompt_too_long"` on the result |
| `isAgentErrorResponse` (`delivery-pipeline.ts`) | `api-error.txt`, `usage-limit.txt` | `is_api_error_message` and `error` on the frame |
| `"No conversation found"` (`sdk-result.ts`, `turn-attempts.ts`, `live-session-manager.ts`) | `no-conversation.txt` | `startup_failure_reason: "resume_target_not_found"` on the result |
| `UNAVAILABLE` / `PROVIDER` (`provider-trouble.ts`: the memory check, a forced compaction's summary call) | `billing.txt`, `auth.txt`, `api-error.txt`, `usage-limit.txt` | `error` kind on the frame (`billing_error`, `authentication_failed`, `rate_limit`, `server_error`); `api_error_status` and `api_error` on the result, read first for `PROVIDER` |
| `isErrorLine`, `summaryRetryOf` (`lcm/summary-failure.ts`) | all but `no-conversation.txt` | as `classifyTurnError`, read first; also `api_error_status`, a rejected `rate_limit_event` and `system/api_retry`. `isErrorLine` judges only a successful answer's text; a typed `invalid_request`, `model_not_found` or `unknown` is not taken for trouble on the way by a word in its message |
| `/^\[Request interrupted by user(?: for tool use)?\]$/` (`web/sdk-transcript.ts`) | `cli-contract.json` `prose` | none on the record; the result's `subtype: "error_during_execution"` |
| `/process (?:exited|terminated by signal)/` (`sdk-result.ts`) | not captured | `errorClass` on the SDK's error (Tomo already reads it) |
| safeguard prefix (`api-errors.ts`) | not captured: needs a real refusal | `api_refusal_category` / `stop_reason: "refusal"` |

## Inventory

**Where** names the file (its path under `src/`, the folder left out where the name is unique) and the declaration that relies on it; `tests/cli-contract-version.test.ts` checks that each file has that declaration.

**Probe** names the file (`session`, `context`, `loads`, `shell`, `errors`, `frames`, `auth`, `cron`, `env`, `parity`, `corpus`), or an existing contract test:

- `echo`: `claude-cli-echo-contract`
- `internals`: `agent-sdk-internals-contract`
- `projdir`: `sdk-project-dir-agreement`
- `webtx`: `web-sdk-transcript-agreement`
- `chain`: `lcm-chain-contract`

A row not probed says why.

**Fakes** says whether scripted-sdk (S) and agent-mocks (M) model it:

- `yes` / `no`;
- `event`: a test hand-builds the frame, so its shape is that test's belief;
- `n/a`: the fakes do not reach it.

129 rows. Probed: 84, by the new probes (72) or only by an existing contract test (12). Some are probed in part; the row says which part.

Not probed: 45.

- A real model or a real refusal: 8.
- The owner's login, Keychain or a subscription: 8.
- A plugin, an MCP server, a hook, a worktree or a second CLI set up: 8.
- A long session or a timing condition: 5.
- Not the CLI, or only logged: 2.
- Not yet, though an offline probe could reach them: 14. These are marked "not yet" or "next step".

### 1. CLI prose

| # | Relied on | Where | If it changes | Probe | Fakes |
|---|---|---|---|---|---|
| 1 | Safeguard refusal prefix | `api-errors.ts` `isSafeguardError` | no /rewind hint; error queued as a note | not probed: needs a real refusal | S text, M text |
| 2 | "Not logged in" / "Please run /login" | `api-errors.ts` `needsClaudeLogin` | web shows "run /login"; hint lost | corpus (quoted lines). Not probed live: with no credentials the CLI looks in the macOS Keychain | S text |
| 3 | "You've hit your … limit" | `api-errors.ts` `isUsageLimitError` | no usage-limit class or wake | errors, corpus | S text |
| 4 | Auth wording | `api-errors.ts` `classifyTurnError` | auth class lost in notices | errors (invalid key), corpus | S text |
| 5 | Context overflow wording | `api-errors.ts` `isContextOverflowError` | never force-compacted | errors, corpus | S text |
| 6 | A reply that is an error | `delivery-pipeline.ts` `isAgentErrorResponse` | error shipped as a reply | errors, corpus (finding 8, fixed) | S `API Error: <kind>` |
| 7 | Reset time in the limit line | `usage-limit-reset.ts` `RESET_RE` | guessed wake delays | errors, corpus | n/a |
| 8 | "No conversation found" in `errors[]` | `sdk-result.ts` `SdkResultError.isResumeMissing` | lost conversation not reset | session, corpus, parity | S yes (a resume of a conversation it never wrote), M no |
| 9 | Same text in thrown errors | `live-session-manager.ts` `LiveSessionManager.createOpencodeSession`, `turn-attempts.ts` `isRecoverableSessionError` | no retry; stale link | session (text and result) | S no |
| 10 | Child death wording | `sdk-result.ts` `saysCliGone` | no retry after CLI death | not probed: not yet (a SIGKILL during a turn would show it); `errorClass` read by `internals` | S yes (`exit`, `signal`) |
| 11 | Memory check's `UNAVAILABLE` / `PROVIDER` | `verify-session.ts` `resultFailure` | check misreports | corpus lines through `sdkVerifySession` (finding 9, fixed) | n/a |
| 12 | `tomo init` rate-limit regex | `init-setup.ts` `RATE_LIMIT_RE` | rate-limited user sent to login | not probed: needs `claude -p` with a login | n/a |
| 13 | Failure detail JSON fragments | `subsessions/failure.ts` `classifyFailure` | wrong resume hint | not probed: needs a real refusal category | n/a |
| 14 | MCP 401 text | `mcp-auth-refresh.ts` `isMcpAuthErrorText` | expired MCP token not refreshed | not probed: needs an OAuth MCP server | n/a |
| 15 | Prompt predictor's "nothing to suggest" | `sdk-signals.ts` `META_SUGGESTION` | meta chip in composer | not probed: needs a real model's suggestion | event |
| 16 | Interrupt marker records | `web/sdk-transcript.ts` `INTERRUPTION` | interrupts counted as turns | frames (both wordings), parity | S one wording (pinned) |
| 17 | `<task-notification>` envelope | `web/sdk-transcript.ts` `TASK_NOTIFICATION_OPEN` | reports shown as user messages | frames (report reaches the model) | M `pushTaskNotificationTurn` |
| 18 | WebSearch result format | `web/sdk-transcript.ts` `searchResultLinks` | no links in web view | not probed: WebSearch is server-side | n/a |
| 19 | `<system-reminder>` blocks | `web/subagent-reader.ts` `userText` | reminders as messages | session (steer arrives in one) | n/a |
| 20 | Scaffold tags in model text | `scaffold-filter.ts` `ENVELOPE_LINE_RES` | scaffolding reaches chats | not probed: model output | n/a |
| 21 | macOS `security` errors | `usage-credentials.ts` `keychainErrorKind` | n/a (not the CLI) | not probed: not the CLI | n/a |

### 2. Stream fields

| # | Relied on | Where | If it changes | Probe | Fakes |
|---|---|---|---|---|---|
| 22 | Frame `error` kinds; `api_error: "usage_limit_reached"` | `sdk-signals.ts` `SdkErrorKind` | no typed error; a plan limit read as a short one (the line still names it) | errors (7 kinds, the mark; findings 5, 10) | S yes, incl. `overloaded`; no mark |
| 23 | Error frame's text is the error line | `live-session.ts` `LiveSession.handleEvent` | error shipped as reply | errors | S yes |
| 24 | `system/api_retry` fields | `sdk-signals.ts` `systemSignal` | no retry indicator | errors | event |
| 25 | `status: compacting` then null | `sdk-signals.ts` `systemSignal` | badge sticks | frames | event |
| 26 | Refusal subtypes | `sdk-signals.ts` `systemSignal` | no refusal signal | not probed: needs a real refusal | event |
| 27 | `rate_limit_event` fields; a rejection said once, with the first failure, not with each after | `sdk-signals.ts` `rateLimitSignal`, `usage-limit-reset.ts` `RejectedWindows` | no failover; wrong wake; a reset forgotten after the first failure | errors (subscription), context | event |
| 28 | `tool_progress` on a timer | `sdk-signals.ts` `toolProgressSignal` | inactivity timer wrong | not probed: timing over a long tool | event |
| 29 | `prompt_suggestion` | `sdk-signals.ts` `sdkSignalOf` | no suggestion | not probed: needs a real model | event |
| 30 | Result fields and subtypes | `sdk-result.ts` `SdkResultLike` | success misread | errors, session, frames | S yes, M partial |
| 31 | Cumulative cost per process | `usage-counters.ts` `stepUsage` | ledger miscounts | not probed: not yet (the stand-in could send usage) | S no |
| 32 | Attribution by `user_message_uuids`; zero-turn result for a re-delivered report | `live-session.ts` `LiveSession.whoseResult` | replies shift a turn | parity (stamps); frames (self-started result). Re-delivery on resume not probed: timing | S yes |
| 33 | Client uuid stamped back | `read-receipts.ts` `consumedUuidsOf` | no receipts | session, parity | S yes, M off by default |
| 34 | `parent_tool_use_id` on subagent frames | `live-session.ts` `LiveSession.handleEvent` | subagent text delivered | frames | event |
| 35 | `aborted`, `supersedes` | `live-session.ts` `LiveSession.handleEvent` | cut-off replies unmarked | not probed: no offline trigger | S yes |
| 36 | Frame `timestamp` | `live-session.ts` `finishedAt` | block time wrong | not probed: not yet (shape only) | S yes |
| 37 | Agent/Task `subagent_type` | `live-session.ts` `LiveSession.handleEvent` | wrong kind | frames | event |
| 38 | `origin.kind: task-notification`, `runId` | `live-session.ts` `LiveSession.whoseResult` | reports due forever | frames | S yes |
| 39 | `isReplay` echoes | `live-session.ts` `LiveSession.handleEvent` | steers wait out the timeout | echo, session | S yes, M yes |
| 40 | tool_result fields | `live-session.ts` `LiveSession.logToolResults` | results lost | session, frames | S yes |
| 41 | `command_lifecycle` | `live-session.ts` `CommandLifecycleFrame` | Stop waits out the timeout | parity, internals | S yes (one gap, pinned), M no |
| 42 | `system/init` per turn, naming its messages | `live-session.ts` `LiveSession.followCliTurn` | wrong attribution | parity, frames | S yes, M no |
| 43 | `init.mcp_servers[]` | `live-session.ts` `LiveSession.handleSystemEvent` | MCP health blank | loads (tomo-internal listed) | S no |
| 44 | `system/informational` | `live-session.ts` `LiveSession.handleSystemEvent` | warnings lost | not probed: needs a failing hook or setting | event |
| 45 | `compact_boundary.compact_metadata` | `live-session.ts` `LiveSession.handleSystemEvent` | compaction unseen | frames | event |
| 46 | Task frames and fields | `task-tracker.ts` `TaskSystemMessage` | task panel wrong | frames (agents); `local_bash` not probed: timing | event |
| 47 | `tool_use_summary` | `live-session.ts` `LiveSession.handleEvent` | log only | not probed: log only | n/a |
| 48 | `transportError` values | `cli-turn-tracker.ts` `QUERY_ENDING` | Stop misreads a lost CLI | internals (read from sdk.mjs) | S yes |
| 49 | `errorClass` on death | `sdk-result.ts` `cliDied` | wrong retry | internals | S yes |
| 50 | `getContextUsage()` shape | `session-usage-meter.ts` `ContextReading` | nudges stop | not probed: not yet (a control request on a probe session) | n/a |
| 51 | `get_usage` reply | `subscription-profiles.ts` `readControlResponse` | failover unknown | not probed: needs a subscription login | n/a |

### 3. Files

| # | Relied on | Where | If it changes | Probe | Fakes |
|---|---|---|---|---|---|
| 52 | Session dir name | `runtime-paths.ts` `SDK_PROJECT_NAME_MAX` | no file found | session, projdir | S yes |
| 53 | `<id>.jsonl` | `sessions/store.ts` `getSdkSessionPath` | no file found | session | S yes |
| 54 | Subagent transcripts and meta | `web/sdk-transcript.ts` `subagentTranscriptFile` | SendMessage cannot resume | webtx; frames runs a subagent, files not asserted | n/a |
| 55 | Record shapes | `web/sdk-transcript.ts` `parseEntry` | unreadable entries | session (kinds fixture), webtx | S partial |
| 56 | Message as `user` under uuid; fold as `queued_command` | `folded-steer.ts` `transcriptHoldsMessage` | fold shown twice or lost | session | S yes (the message before init with eager flush, at the next model frame without) |
| 57 | Loader honours a written summary | `lcm/compact.ts` `prepareRewrite` | history lost | chain | n/a |
| 58 | Raw uuid regexes for relink | `lcm/relink.ts` `relinkCompactOrphans` | orphans | chain | n/a |
| 59 | Mirror of the SDK loader | `lcm/loader-ids.ts` `loaderVisibleIds` | chain check wrong | chain | n/a |
| 60 | `getSessionMessages({dir})` | `lcm/chain-check.ts` `sdkLoadChain` | check fails | chain | n/a |
| 61 | Local "Prompt is too long" pre-check | `lcm/stale-usage.ts` `capStaleUsage` | stuck session | not probed: needs a long transcript with real usage | n/a |
| 62 | Active chain walk | `lcm/force-compact.ts` `activeChain` | wrong chain | chain | n/a |
| 63 | Image and result shapes to prune | `lcm/prune-tools.ts` `BlockPruner.toolResult` | not pruned | not probed: not yet (an MCP tool can return an image) | n/a |
| 64 | Empty text blocks resent | `sessions/repair.ts` `repairSdkSessionFile` | resume rejected | not probed: not yet (the stand-in can send an empty text block) | n/a |
| 65 | /rewind (`forkSession`, origins) | `session-rewind.ts` `prepareSessionRewind` | wrong turns | not probed: not yet (fork a probe transcript) | n/a |
| 66 | `sessions/<pid>.json` | `web/machine-sessions.ts` `MachineSessions` | machine view empty | not probed: not yet (written by an interactive CLI only) | n/a |
| 67 | Credentials location | `usage-credentials.ts` `KEYCHAIN_SERVICE` | "logged out" | not probed: the owner's Keychain | n/a |
| 68 | `installed_plugins.json` | `plugins.ts` `InstalledPluginsFile` | plugins unseen | not probed: needs plugins installed | n/a |
| 69 | `CLAUDE_CONFIG_DIR` moves `projects/` | `profile-history.ts` `prepareProfileHistory` | profiles split history | session (file under the config dir) | n/a |
| 130 | A failed turn's prompt is in the next request exactly when the session file has it on its active chain after the newest compact boundary; the CLI does not resume the last record of a file with a branch left in it | `context-view.ts` | a note named that the model does not see, or repeated after every failed turn | context | S no, M `transcriptPath` (written by the test) |
| 122 | `<workspace>/.claude/scheduled_tasks.json`: the CLI's durable cron jobs, one file per workspace; no session has the tools now, and an old file is denied to groups | `sdk-options.ts` `CLI_SCHEDULER_TOOLS`, `group-fs-policy.ts` `fixedDenyDirs`, row 129 | a group reads or cancels the owner's job | cron (finding 1, fixed) | n/a |

### 4. What the CLI loads

| # | Relied on | Where | If it changes | Probe | Fakes |
|---|---|---|---|---|---|
| 70 | `settingSources: ["project"]` loads CLAUDE.md and `.claude/settings.json` | `setting-sources.ts` `SDK_SETTING_SOURCES` | memory or hooks gone | loads (CLAUDE.md); hooks seen once while exploring, not asserted | n/a |
| 71 | Inline settings over stdin | `sdk-options.ts` `sdkOptions` | protections off | env: `disableSkillShellExecution` (row 124). Not probed: `autoMemoryEnabled: false` (the CLI's prompt and requests showed no change with it on, offline), `disableClaudeAiConnectors` (needs a login), `deniedMcpServers`, `attribution` (its text reaches the request; not asserted) | n/a |
| 72 | `crossSessionInbound` in `claude -p` | `cross-session-guard.ts` `CROSS_SESSION_DISALLOWED_TOOLS` | other sessions get in | not probed: needs two live CLIs | n/a |
| 73 | Tool names; disallowed tools | `sdk-options.ts` `sdkOptions` | tools on that should not be | loads, cron (finding 1, fixed) | n/a |
| 74 | `.mcp.json` discovery; spaces with no tools | `sdk-options.ts` `sdkOptions` | foreign MCP servers | not probed: `strictMcpConfig` set | n/a |
| 75 | System prompt snapshot on resume | `sdk-options.ts` `sdkOptions` | a group sees the owner's prompt | session | S no |
| 76 | Dynamic boundary split | `system-prompt-blocks.ts` `SdkBoundary` | cache misses | not probed: not yet (the split is visible in the request's system blocks) | n/a |
| 77 | Env vars Tomo sets | `sdk-options.ts` `buildSdkEnv` | group protections fail open | env: every name Tomo sets or removes, over owner, group and task, is one the binary reads. Behaviour: rows 123–127 and 129, loads (`DISABLE_CLAUDE_MDS`), session (eager flush set for owner, group and task, and what it does) | n/a |
| 123 | `CLAUDE_CODE_DISABLE_FILE_MENTIONS` on every session: a typed `@path` is not pasted into the prompt | `sdk-options.ts` `ALWAYS_ON_SDK_ENV` | a group typing `@memory/private/…` gets the file in its prompt | env, with the control (unset, the file reaches the request) | n/a |
| 124 | `disableSkillShellExecution` in a group's session: a skill's `` !`cmd` `` is not run | `sdk-options.ts` `sdkOptions` | a group runs a shell command through a skill | env, with the control | n/a |
| 125 | `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1` and `MAX_CONCURRENT_SUBAGENTS=5` in a task | `sdk-options.ts` `SUBSESSION_SDK_ENV` | an unattended task's agents spawn without end | env: a task's subagent is offered no `Agent` tool, with the control; the concurrency cap is a name the binary reads, its effect not probed | n/a |
| 126 | The CLI's re-prompt after a task's turn with no text | `sdk-options.ts` (sets nothing) | a task is pushed to `task_reply` after a silent turn | env: the re-prompt comes, and no name the CLI reads stops it (finding 6) | n/a |
| 127 | `ENABLE_PROMPT_CACHING_1H` | `sdk-options.ts` `buildSdkEnv` | five-minute cache, re-paid | env, with the control | n/a |
| 78 | Auto-compact window minimum | `config/subsessions.ts` `MIN_AUTO_COMPACT_WINDOW` | compacts early | not probed: long transcript | n/a |
| 79 | One-shot query env | `force-summarizer.ts` `sdkForceSummarizer` | retries | not probed: not yet (offline-probable) | n/a |
| 80 | `CLAUDE_CONFIG_DIR` selects the account | `subscription-profiles.ts` `subscriptionProfileEnv` | wrong account | session, auth (config dir in use) | n/a |
| 128 | The credential and provider names a CLI child may inherit, per child (`CLI_CREDENTIAL_ENV`) | `cli-credential-env.ts` | another account, auth flow or endpoint | env: the credential-like names in the binary are recorded (`credentialEnv`) and each is decided; a profile's, a group's and an API-key session's real CLI, with a fake value for each in the daemon's environment (finding 7) | n/a |
| 129 | `CLAUDE_CODE_DISABLE_CRON` on every CLI: a job in the workspace's `.claude/scheduled_tasks.json` does not fire | `sdk-options.ts` `ALWAYS_ON_SDK_ENV` | an old job's prompt, the owner's words, starts a turn in a group's CLI | cron, with the control (unset, the job fires) | n/a |
| 81 | Instruction files from cwd, parents, subfolders; files they `@`-import | `policy-config.ts` `CLI_INSTRUCTION_FILES`, `owner-instructions.ts` | a group writes the owner's prompt | loads (finding 2, fixed) | n/a |
| 82 | `.claude/`, `.git/` writes reach `canUseTool` | `skills-guard.ts` `PROTECTED_ROOTS` | skills writable | not probed: needs a write to `.claude` under bypass | n/a |
| 83 | Hook merge, last `updatedInput` wins | `bash-sandbox.ts` `foreignPreToolUseHookSource` | sandbox rewritten away | not probed: plugin hooks (an e2e covers one case) | n/a |
| 84 | Hook contracts | `claude-tool-call.ts` `ClaudeHookCallInput`, … | guards skipped | shell runs Tomo's PreToolUse (withheld shell); others not probed one by one | n/a |

### 5. The shell

| # | Relied on | Where | If it changes | Probe | Fakes |
|---|---|---|---|---|---|
| 85 | rm stand-in first on PATH | `bash-sandbox.ts` `PATH_WITHOUT_RM_GUARD` | `rm` breaks in groups | shell | n/a |
| 86 | `CLAUDE_CODE_TMPDIR` holds output and socket | `group-temp.ts` `PREFIX` | groups read others' output | shell (group writes its temp dir); socket not asserted | n/a |
| 87 | Shell inherits Tomo's env | `session-env.ts` `stampSessionIdentity` | tools lose the session key | shell | n/a |
| 88 | git outside the sandbox for worktrees | `private-memory-guard.ts` `asksForWorktree` | escape | not probed: worktree subagents | n/a |
| 89 | Grep path trimming; glob base | `permission-paths.ts` `isAmbiguousPath` | guard misses a path | not probed: not yet (the stand-in can call Grep with odd paths) | n/a |

### 6. Frames, order, control requests

| # | Relied on | Where | If it changes | Probe | Fakes |
|---|---|---|---|---|---|
| 90 | `cancelAsyncMessage` | `live-session.ts` `CancelsQueuedMessages` | queued message survives Stop | internals | S yes |
| 91 | `interrupt()` → `still_queued` | `live-session.ts` `LiveSession.askCliToStop` | wrong Stop | not probed: not yet (shape only) | S yes |
| 92 | Queued message survives interrupt; latch | `live-session.ts` `LiveSession.stop` | wrong Stop | not probed: order-dependent, covered by the harness's belief | S yes |
| 93 | `stopTask`, `backgroundTasks` | `live-session.ts` `LiveSession.stopTask` | agents killed | not probed: not yet (a held background agent would do) | n/a |
| 94 | `getTaskOutput` | `live-session.ts` `LiveSession.getTaskOutput` | no output | internals | S no |
| 95 | `supportedCommands`, `mcpServerStatus`, … | `query-tooling.ts` `QueryTooling.readSkills` | tooling fails | session (`mcpServerStatus` used to sync) | n/a |
| 96 | `priority: "next"` drains at tool boundaries | `live-session.ts` `LiveSession.steer` | steer waits | session, echo | S yes |
| 97 | `mcpServersDelivery: "initialize"` | `live-session.ts` `LiveSession` | argv leak | loads (Tomo's options run) | n/a |
| 98 | Options in use (thinking display, summaries) | `sdk-options.ts` `sdkOptions` | thinking shown | not probed: needs real thinking | n/a |
| 99 | `result.result` text | `live-session.ts` `LiveSession.handleResult` | reply lost | errors, parity | S yes |
| 100 | At init the transcript is written | `live-session.ts` `LiveSessionSettings.onInit` | a new conversation linked with nothing to resume | session, parity: with eager flush, which Tomo sets, the message is in it; without, not (findings 3, 4) | S yes, both ways |
| 101 | `/compact <instructions>` over stream-json | `turn-plan.ts` `compactTurn` | compaction ignored | frames | S no |
| 102 | `_meta["claudecode/toolUseId"]` | `internal-server.ts` `callIdOf` | sender proxy loses the call | not probed: not yet (the held tool can read its request meta) | n/a |
| 103 | MCP name mangling | `mcp-access.ts` `mcpToolServerName` | wrong allow list | loads (`mcp__tomo-internal__list_sessions`); connectors not probed | n/a |
| 104 | Agent runs in background by default | `spawn-gate.ts` `SUBAGENT_TOOLS` | spawn gate wrong | frames (explicit `run_in_background` both ways); the default not asserted | n/a |

### 7. Resume

| # | Relied on | Where | If it changes | Probe | Fakes |
|---|---|---|---|---|---|
| 105 | Planned `sessionId` used | `sdk-options.ts` `sdkOptions` | link wrong | parity (planned id), session | S yes |
| 106 | `replay-user-messages`, `allow-account-switch` | `sdk-options.ts` `sdkOptions` | steering off; resume refused | session (replay); account switch not probed: needs two accounts | S yes |
| 107 | Relink then repair before resume | `claude-runtime.ts` `ClaudeRuntime.prepareResume` | resume fails | chain | n/a |
| 108 | Resume-missing, cumulative usage, re-delivered report | (items 8, 31, 32) | as there | session (missing; a new conversation under an existing file's id refused), parity (missing); others not probed | S partial (refuses a missing one) |
| 109 | A fresh CLI's one-off "Not logged in" | `live-session.ts` `LiveSession.resendAfterAuthFailure` | auth resend | not probed: a race in the CLI's login read | S no |

### 8. Process lifecycle

| # | Relied on | Where | If it changes | Probe | Fakes |
|---|---|---|---|---|---|
| 110 | `transport.process` | `live-session.ts` `LiveSession.cliChild` | wait on close wrong | internals | S yes |
| 111 | Close: stdin end, SIGTERM, SIGKILL; writes until exit | `live-session-manager.ts` `SDK_CLI_KILL_MS` | lost lines | session (SIGTERM flushes; SIGKILL loses) | S yes (`freeze`) |
| 112 | Exit 0 after a code means accepted | `claude-login.ts` `ClaudeLoginManager.start` | false success | not probed: needs a real code | n/a |

### 9. Login and refresh

| # | Relied on | Where | If it changes | Probe | Fakes |
|---|---|---|---|---|---|
| 113 | `auth login` with full-link env and `BROWSER` | `claude-login.ts` `ClaudeLoginManager` | /login fails | auth | n/a |
| 114 | Link scraped from output | `claude-login.ts` `LOGIN_URL_RE` | "no sign-in link" | auth (both forms) | n/a |
| 115 | `code#state`, state matches the link | `claude-login.ts` `ClaudeLoginManager.complete` | code refused | auth (state in the full link and the browser's); the exchange not probed: needs an account | n/a |
| 116 | Verification command | `claude-login.ts` `CLAUDE_VERIFY_ARGS` | false failure | not probed: needs a login | n/a |
| 117 | `claude -p /usage` refreshes OAuth | `agent/usage.ts` `CLAUDE_REFRESH_ARGS` | token expires | not probed: needs a login | n/a |
| 118 | `get_usage` over stream-json | `subscription-profiles.ts` `readProfileUsage` | failover unknown | not probed: needs a subscription | n/a |
| 119 | `claude --version`, interactive login | `init-setup.ts` `checkClaudeRuntime` | init fails | auth (`--version`) | n/a |

### 10. Binary resolution

| # | Relied on | Where | If it changes | Probe | Fakes |
|---|---|---|---|---|---|
| 120 | Tomo's resolver order matches the SDK's | `claude-login.ts` `resolveClaudeExecutable` | /login signs in another binary | auth | n/a |
| 121 | `errorClass`, control-request rejection | `sdk-result.ts` `cliDied` | Stop and retry wrong | internals | S yes |

## Needs a manual probe

These need a real model, the owner's login, or an account state:

- **A safeguard refusal and a model refusal fallback:** their lines, `api_refusal_category`, `stop_reason`.
- **An expired OAuth token mid-session:** its wording and `error` kind. Also the one-off "Not logged in" of a fresh CLI.
- **The full login code exchange:** exit 0, the credentials written for the binary sessions use.
- **`claude -p /usage` refreshing a token,** and `get_usage` over stream-json on a subscription.
- **`claudeAiConnectors` off** in a group's session (row 71): needs a login with connectors.
- **The prompt predictor's suggestions,** and thinking under `display: "omitted"`.
- **A weekly limit line with a date,** to replace the quoted one in `usage-limit.txt`.
- **A long session reaching auto-compaction and the local "Prompt is too long" pre-check.**
