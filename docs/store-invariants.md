# The stores of what exists and what is scheduled: invariants

This file covers the durable stores that say which conversations exist and what runs when, and what each keeps true when the process dies, a write fails, or another process writes the same store meanwhile:

- the session registry: `_sessions.json`, its `.bak`, its lock, the `.corrupt-<ts>` names a recovery leaves (`SessionRegistryFile`, `src/sessions/session-registry-file.ts`), and what `SessionStore` (`src/sessions/store.ts`) does to it: link, retire, clear, rewind, switch runtime, per-message bookkeeping, the re-key of a legacy DM (with its transcript move, the legacy-stem ledger `_legacy_stems.json` and the pending notes in `tomo.db`), and what every start does (temp sweep, `.bak` seed, expiry cleanup, recovery from `.bak`);
- the daemon's whole-file stores, `pauses.json` and `summons.json` (`KeyedJsonFile`, `src/sessions/keyed-json-file.ts`, behind `PauseStore` and `SummonStore`);
- cron: the `cron_jobs` table (`CronStore`, `src/cron/store.ts`, each mutation one `BEGIN IMMEDIATE` transaction), the scheduler's tick (`CronScheduler`, `src/cron/scheduler.ts`: recovery, the staleness pass, the owner report, the due-scan, the claim, the turn, the outcome and its retries), and the one-time import of the old `jobs.json`.

For each invariant it says where the code keeps it and which test holds it. It is written from the code; when the two disagree, the code is right and this file needs a fix.

Out of scope: the sub-session store (`task:` rows, `src/agent/subsessions/`): a state machine of its own with its own recovery, held by `tests/subsessions-service-recovery.test.ts` and `subsessions-store.test.ts`, and too large to add here without sampling it. Also the people registry, todos, memory, transcript appends (the ingress harness, `docs/ingress-recovery-invariants.md`) and transcript rewrites (`docs/transcript-rewrite-invariants.md`).

## The harness

`tests/helpers/store-harness.ts` runs the real stores on a real temp directory. The test files mock `node:fs` and `src/sleep.js` with `tests/helpers/rewrite-fs-seam.ts` (the seam of the rewrite harness; this slice adds the stores' file roles and the SQLite fault codes) and `src/db/sqlite.js` with `tests/helpers/store-db-seam.ts`, which wraps `node:sqlite`: opening a database and every statement (`sql.begin`, `sql.select:<table>`, `sql.insert:<table>`, `sql.update:<table>`, `sql.delete:<table>`, `sql.commit`...) is a point like any fs call. The scheduler's fake agent adds `turn:agent` (the turn starts), `turn:agent-done` (it ended) and `turn:owner` (the owner report is delivered).

At a point the seam can kill the process just before or just after the call, or fail it: a file write with `ENOSPC` (also torn: half the bytes written), `EIO` or `EACCES`, a file read with `EIO`, a SQLite statement that writes with `SQLITE_FULL` or `SQLITE_IOERR`, a read with `SQLITE_IOERR`, a `BEGIN` with `SQLITE_BUSY`. A kill closes the dead process's database connections (SQLite rolls back the open transaction, as it does for a dead process), leaves its locks with a dead owner pid, and the next start runs two hours later (cron: two minutes, and three hours for the downtime runs).

Every run starts at one fixed instant in one fixed zone (`TZ=UTC`, set by the harness, whatever the machine's): cron expressions are read in local time, so no result may depend on the hour or the zone the suite starts in. `TOMO_STORE_HARNESS_BASE` (an ISO instant) moves the start to run the set at other hours.

`enumerate` records a dry run's points, then runs once per point: every point, none sampled. The dry run is checked too (labelled `dry run`), and a registry scenario's dry run must also land its expected result (`wrong-result`), so a change every run shares cannot pass as the reference. `interleave` runs another process's whole operation just before each point, deferred while the operation holds the registry, ledger or transcripts lock or is inside a SQLite write transaction (it would wait there), and once more at the end. After each run comes what a real install does next:

- registry: the operation's process answers (after a throw, what it says the key holds), then the next start (`new SessionStore`: sweep, seed, cleanup), and for the re-key the owner adoption's retry;
- keyed files: the next start, which sweeps `data/` as `AgentMaintenance` does, then reads the file;
- cron table: a new `CronStore` reads the rows; scheduler: a restart after the kill, ten minutes of ticks 30 s apart, then a second restart and a tick.

Then `tests/helpers/store-checker.ts` names each violation with a stable code:

| Code | Meaning |
|---|---|
| `mixed` | The registry's links (which key holds which session, active or retired, runtime, parked ids) are neither the state before nor the operation's whole result. Whole-file store: rows neither before nor after. Table: rows neither. |
| `false-ok`, `false-fail` | The operation returned and its change is not on disk; it threw and its change is. Cron `false-ok:<job>`: a job records `ok` for a run whose turn never ended. |
| `rewrote-unreadable` | A read of the file failed and the process replaced the file before reading it again: written from what it did not read. |
| `missing-registry`, `torn-registry`, `missing-file`, `torn-file` | The file that existed is gone, or does not parse. |
| `two-active:<key>` | Two active entries for one key. |
| `forgot:<id>` | A session id named before is named by no entry and its SDK file is still there: nothing will ever delete or resume it. |
| `deleted-live:<id>` | The SDK file of an entry that is not expired is gone. |
| `memory-ahead` | After a link change threw, the same process answers a link the file does not hold. |
| `bak-torn`, `bak-stale` | The backup does not parse; restoring it would lose or change a link (an extra retired entry is allowed: the next cleanup removes it). |
| `lock-left`, `orphan-tmp`, `corrupt-pileup` | Once recovery ran: the registry lock dir, a temp file, more than one `.corrupt-` name. |
| `lost-update:<who>` | Another process's change (`cli`) or the operation's own (`daemon`) is not on disk after both ran. |
| `dropped-row:<row>` | A row of the wrong shape, carried verbatim by design, is gone. |
| `unrecorded-stem:<key>` | A stub was removed and its legacy stem is not in the ledger. |
| `bak-missing` | A start left no `.bak` beside a registry with links. |
| `lost-note`, `dup-note`, `stranded-note` | A re-key lost or doubled the key's pending notes, or left some under the old key. |
| `lost-transcript:<seq>`, `dup-transcript:<seq>`, `unreadable-transcript` | A re-key lost or doubled a transcript record, or the new key cannot read its history. |
| `cleaned-unreadable`, `expired-kept:<id>` | The cleanup deleted a file while the registry could not be read; an expired file or entry survived the start. |
| `refused-after-import`, `lost-job:<id>`, `undigested-import` | After the import of `jobs.json`: the store refuses; a job is missing; the table holds the file's jobs while the file is still at its path and its digest is not recorded (every store call would refuse). |
| `ran-after-remove:<job>`, `ran-disabled:<job>` | A turn started after another process removed or disabled the job. |
| `ran-twice:<job>` | Two turns for one slot of one job; for a one-shot, two turns at all. |
| `false-interrupted:<job>` | A job reads as interrupted though no process died during the stretch. |
| `reran-interrupted:<job>` | A run a crash cut short before the start ran again on its own (a one-shot at all, a recurring job for the same slot). |
| `told-twice:<job>` | Two delivered owner reports named the job in one stretch: one incident told twice. |
| `resurrected:<job>` | A removed job is back. |
| `lost-run:<job>` | A job due at the start never ran, and nothing will tell the owner or fire it (not removed, disabled or rescheduled by the owner meanwhile). |
| `dead-shape:<job>`, `ghost-next:<job>` | Enabled with no next run (nothing ever fires it); disabled with a next run (shown, never fired). |
| `untold:<job>` | A notice for the owner (skipped, interrupted) is still pending after the stretch, though reports went through. |
| `wrong-result` | A registry scenario's undisturbed run did not land the result the scenario expects. |
| `nondeterministic:<i>` | A run fired at another point than its dry run reached there. |

Every check is a pure function of `store-checker.ts`, and `tests/store-checker.test.ts` tests every code above both ways: the state that must raise it, and the nearest state that must not (`nondeterministic` through `enumerate` itself, on a scenario that changes its calls between runs).

The runs:

| File | What |
|---|---|
| `store-registry-crash.test.ts` | Every registry scenario: kill before and after each write point; EIO at each file read |
| `store-registry-faults.test.ts` | Every registry scenario: ENOSPC (whole and torn), EIO, EACCES at each write point; the re-key's notes database: SQLITE_FULL, SQLITE_IOERR at each statement that writes, SQLITE_IOERR at each read, SQLITE_BUSY at each `BEGIN` |
| `store-registry-interleave.test.ts` | Seven registry scenarios against `tomo config sessions` clearing a group (a CLI process: its own start, then the clear) at every point |
| `store-cron-crash.test.ts` | Each `CronStore` mutation, the scheduler's first tick after a start (restarted 2 min and 3 h later), the `jobs.json` import: kill before and after each write point and turn boundary, every SQLite fault, EIO at each file read; the import also ENOSPC, torn, EACCES |
| `store-cron-interleave.test.ts` | The tick against `tomo cron` removing the one-shot, disabling the hourly job, rescheduling it, at every point |
| `store-keyed-files.test.ts` | `/pause`, `/resume`, `/summon`, `/dismiss`: kills, write faults, read faults |
| `store-findings.test.ts` | One run per finding, with what the stores hold afterwards (`pinnedStore("…")`), and invariants a sweep cannot show |

In all 3,168 runs of a scenario, each checked: 1,997 kills and faults and 311 placements for the registry, 520 and 252 for cron, 88 for the keyed files; plus the findings tests' single runs. The new files take about 13 s with two workers, at any start hour and in any `TZ`.

### Harness fidelity: what it does not model

Ranked by how much each could hide.

1. **Power loss.** A kill keeps every completed write; `fsync` is a point but flushes nothing, and SQLite runs with `synchronous=OFF` in tests (`relaxDurabilityForTests`). The registry's `fsync: true` and SQLite's WAL durability are not tested here. `pauses.json` and `summons.json` are written without `fsync` (`KeyedJsonFile.save`): after a power loss the rename can survive with no data, a 0-byte file the next start reads as unreadable (nothing in it applies until repaired). Not run; seen in the code (Q3, P1).
2. **Atomic insertion and exclusion.** Another process runs whole between two calls, and is deferred out of every lock and write transaction: the lock's and `BEGIN IMMEDIATE`'s exclusion is assumed, not tested. The `cli` actor shares the daemon's SQLite connection (one shared connection per path per process), so two connections never meet here. Real exclusion is held elsewhere: `tests/store-cross-process-lock.test.ts` and `file-lock.test.ts` for the lock with real processes, `db.test.ts` ("writing at once all land … while another holds the write lock") and `cron-db.test.ts` ("a CLI change waits for the daemon's write …") for `BEGIN IMMEDIATE` across two connections.
3. **One process.** All actors share a pid; a killed actor's lock records are rewritten to a dead pid, as a real crash leaves them. Lock re-entry (`heldLocks`) is per pid, which is why the other actor never runs inside a lock.
4. **`existsSync` and `statSync` faults.** The seam makes a failed `existsSync` return false, as Node does for any error; R2 and R3 come from that.
5. **The daemon around the stores.** The link store's retry of a refused link (`SessionLinkStore`, `unpersistedLinks`), the reply of `/pause`, the owner report's text: the findings tests drive these by hand where a finding depends on them.

## Invariants

| Id | Invariant | Where the code holds it | Test |
|---|---|---|---|
| ST1 | The registry is never torn, never missing, never rewritten from what was not read. | Temp + fsync + rename (`writeJsonAtomicSync`); only ENOENT is empty; a failed load refuses every save (`assertLoaded`, `canWrite`); recovery only for 0 bytes or unparseable, in a process holding no entries, never on an I/O error | registry crash, faults (no `torn-`, `missing-`, `rewrote-unreadable`) |
| ST2 | Every link change lands whole or not at all, and says which. | One save per link mutator, re-read on a throw (except R1, two saves; R4) | registry crash and faults (`mixed`, `false-ok`, `false-fail`: only R1 and N2) |
| ST3 | No key has two active entries; a removed entry's stem is in the ledger first. | `setSdkSessionId` clears before it pushes; `ledger.remember` before forgetting (`clearSdkSessionId`, `cleanupExpired`, `migrateSessionKey`) | every registry run (`two-active:`, `unrecorded-stem:`) |
| ST4 | No session is forgotten while its file exists, and no live session's file is deleted. | `stillReferenced`; ledger before forgetting | registry runs, the cleanup of a shared id among them (`forgot:`, `deleted-live:`; R2 is the exception) |
| ST5 | Two processes never lose each other's registry change. | The lock from a forced fresh read to the save (`mutate`) | registry interleave (Q1 is the exception: no lock at all) |
| ST6 | `.bak` holds every link the registry holds once a start has run. | Backup after each link save; `seedBackup` at start; a backup without a `sessions` array is never used | registry runs (`bak-stale`, `bak-missing`); recovery from `.bak` |
| ST7 | A start leaves no lock and no temp, and at most one `.corrupt-` name. | `release`; `sweepStaleTempFiles` at store start and in `data/` at daemon start; the aside link removed if the recovery write fails | every run (`lock-left`, `orphan-tmp`; N1 is the exception) |
| ST8 | A re-key moves the transcript family, the notes and the link together, or the retry finishes it. | `transcriptFamilyMoves` + `moveWithoutClobber` (link, unlink), notes re-keyed in one transaction, registry last; the owner adoption retries | re-key: every kill and fault (R3 is the exception) |
| ST9 | A whole-file store keeps the rows it cannot parse and never writes over a file it could not read (what it answers meanwhile: P1). | `unparsed` carried; `unreadable` refuses saves | keyed files (`dropped-row`, `rewrote-unreadable`); findings (a corrupt file at start) |
| ST10 | A cron mutation lands whole or not at all. | One `BEGIN IMMEDIATE` transaction per mutation, rolled back on a throw | cron table runs (`mixed`, `false-ok`, `false-fail`) |
| ST11 | A due job runs once per slot: never twice, never lost without telling the owner. | `markStarted` before the turn; `recoverInterrupted` before any scan; never re-run automatically; `skipStaleRuns` with a durable notice; outcome retried, then parked (`markUnacked`) | scheduler runs, both downtimes (`ran-twice`, `lost-run`, `false-ok`, `untold`, `told-twice`, `false-interrupted`); findings (a kill between claim and turn) |
| ST12 | A job removed or disabled by another process does not run again and does not come back. | `markStarted(id, dueBy)` refuses a job that is not due any more; `markRun` on a missing job is a no-op | cron interleave (Q2: a run already claimed still runs once) |
| ST13 | A failed write is not retried in a loop. | `pendingAcks`: one attempt per tick, three, then parked; keyed files and registry bookkeeping wait for the next save | findings ("an outcome write that keeps failing") |
| ST14 | The import of `jobs.json` is once: a crash at any point leaves either the file or the table with every job, and the store answering. | Import and digest in one transaction (`id` is the primary key, so a job cannot be in the table twice); the file kept aside before the placeholder is renamed over | cron crash, import (`lost-job`, `refused-after-import`, `undigested-import`) |

## Write points

Every row was run: a kill before and after each, and each fault.

| Operation | Points / writes | A kill there leaves |
|---|---|---|
| Link a stub, retire, rewind, switch runtime | 25 / 18 | Before the rename: as before, the temp swept at the next start. After: the change; the `.bak` written after it, or seeded at the next start |
| Link over a linked session | 35 / 24 | Two saves: between the first rename and the second, the old link retired and no new one (R1) |
| Clear a stub | 35 / 26 | The ledger's lock, temp and rename first: killed there, the stub stays; after the ledger, the registry save as above |
| Bookkeeping (stats, title, participant, last source) | 74 / 48 | Four saves; each lands or not, none is a link |
| Re-key | 61 / 34 (6 SQLite) | Transcripts linked then unlinked (killed between: both names, one inode; the retry finishes), ledger, notes (one transaction), registry: the retry completes from any point |
| Expiry cleanup at start | 51 / 34 (a start: sweep, seed, cleanup) | The expired SDK file unlinked, then the ledger, then the registry: killed after the unlink, the entry stays and the next start forgets it |
| Recovery from `.bak` | 30 / 20 | The `.corrupt-` hard link, then the registry rewritten from `.bak`: killed between, the next start recovers again with a second name (N1) |
| `/pause`, `/resume`, `/summon`, `/dismiss` | 6 / 4 | Temp written, `chmod`, rename: before the rename, the old file and a temp the next start sweeps |
| A cron mutation | 7–12 / 2–5 | `BEGIN`, the select, inserts, updates, deletes, `COMMIT`: killed before `COMMIT`, rolled back |
| The scheduler's first tick | 84 / 10, and 4 turn points | Recovery, staleness pass, report acks, claims, turns, outcomes: a kill between a claim and its outcome is an interrupted run, parked and told (never re-run) |
| `jobs.json` import | 29 / 17 (5 SQLite) | Placeholder or import transaction, the copy aside, the placeholder renamed over: the next start finds the digest and does not import twice |

## Findings

Ranked by severity times likelihood for one owner on one Mac. An open finding is pinned in a test (`pinnedStore("…")`); when a fix makes that test fail, update this section and flip the pin. Likelihoods are estimates, not measurements.

| Rank | Finding | Severity | Likelihood | Fix size | Pinned |
|---|---|---|---|---|---|
| 1 | K1d: a `/dismiss` whose write failed is undone by a restart: the group's messages go to the owner's private session again | Medium | Very low | S | keyed files, findings |
| 2 | K1p: a `/pause` or `/resume` whose write failed is undone by a restart | Low–medium | Very low | S | keyed files, findings |
| 3 | P1: an unreadable `pauses.json` lifts every pause, with only a log line | Low–medium | Very low | S | findings |
| 4 | R1: a link over a linked session is two saves; a kill between leaves the key with no active link | Low | Very low | S | registry crash and faults, findings |
| 5 | R2: an expired SDK file whose delete fails is forgotten with its entry and kept forever | Low | Very low | S | registry crash and faults, findings |
| 6 | R3: a re-key whose `existsSync` of the transcript fails moves nothing and re-keys the rest | Medium | Negligible | S | registry crash, findings |
| 7 | R4: with a bookkeeping change unsaved, a failed in-place link change stays in memory | Low | Very low | S (doc) or M | findings |
| 8 | C1: a recurring job disabled while it runs keeps a next run it never fires | Cosmetic | Low | S | cron interleave, findings |

What the three keyed-file findings share: `KeyedJsonFile.save` logs a failed write as a warning and nothing else, the store keeps the change in memory, and the command (`commands.ts`, `router.ts`) replies as if it held. The write is an atomic rename into `data/`, so it fails when `data/` is not writable (made root-owned by a `sudo` run, a changed ACL) or the disk is full; permissions on the file itself do not matter. A later successful save of the same file writes every row the store holds, which heals it. Fix for all three: `save` returns whether it wrote, and the command says the change holds only until a restart when it did not.

### K1d: a lost `/dismiss` brings the summon back after a restart

- **Sequence**: `SummonStore.delete` drops the group from the map; the write fails. The dismissed group's own messages cannot retry it: `touch` does nothing for a group that is not summoned. Only a save for another reason retries it: another summoned group's message (`touch`, at most once a minute per group), a summon lapsing (`get`), another `/summon` or `/dismiss`.
- **Owner sees**: nothing until a restart; then the group's messages run on the owner's DM session again (the reply goes to the owner's DM; the group is reached only through an explicit `send_message`). The owner believes they ended that. The group's messages land in the owner's private context, the direction the summon guards exist for.
- **Exact conditions**: the write fails at `/dismiss`; no other summons write lands before the daemon restarts; and the restart comes less than `summonExpiryMinutes` (60 by default) after the group's last persisted activity (persisted at most once a minute). Then the summon holds for as long as the group keeps writing within each expiry window, until the owner dismisses again; with `summonExpiryMinutes: 0`, indefinitely.
- **Tests**: keyed files (`/dismiss`: `false-ok` at each write point under every write fault); findings `K1d` (the group's own traffic does not heal it, a restart at 59 minutes resurrects it, at 61 it lapses; another group's traffic heals it).

### K1p: a lost `/pause` or `/resume`

- **Sequence**: `PauseStore.pause` or `resume` changes the map; the write fails. Nothing but the next change of `pauses.json` (another `/pause` or `/resume`) retries it.
- **Owner and group see**: the reply promised the group "not read, not remembered"; after a restart the group's own sandboxed session reads and stores its messages again, with no word. No private memory reaches the group (it stays in its own session). A lost `/resume` keeps the group paused after a restart: the safe direction.
- **Exact conditions**: the write fails at `/pause`, and the daemon restarts before any later change of `pauses.json` succeeds.
- **Tests**: keyed files (`/pause`, `/resume`); findings `K1p`.

A lost `/summon` is the safe direction and heals itself: the group's next message `touch`es the new summon and rewrites the whole file at once (findings `K1s`). It is a note, not a finding.

### P1: an unreadable `pauses.json` lifts every pause

- **Sequence**: `KeyedJsonFile.load` marks the file unreadable (0 bytes, not JSON, no `pauses` object, a read error) and returns no rows; `PauseStore` has no `isUnreadable` handling, so every group reads as not paused. The file is kept and never written over (that part of "Unreadable is not empty" holds), but routing treats unknown as empty. `SummonStore` answers the same case by treating the owner's session as mixed (`noteInitialSummons(…, [MIXED_AUDIENCE_KEY])` in `store-wiring.ts`); the owner is told nothing in either case, only `log.error`.
- **Owner and group see**: every paused group answered again from the next start, as in K1p, until the file is repaired by hand and the daemon restarted.
- **Exact conditions**: `pauses.json` damaged at start: by hand, or by a power loss shortly after a write, since it is written without `fsync` (Q3).
- **Fix**: tell the owner at start, and treat an unreadable file as "every group paused" or refuse group turns until it is repaired.
- **Tests**: findings `P1` (0 bytes and not JSON: no group paused, file kept).

### R1: a link over a linked session is two saves

- **Sequence**: `setSdkSessionId(key, id)` without a matching `replaces`, on a key whose active entry holds another id and no parked links, calls `clearSdkSessionId(key)` (its own save: the old entry retired) and then pushes and saves the new entry. A kill between the two renames leaves the old link retired and no active link; the new session's file is named by no entry. A failure of the second save throws after the first published.
- **Owner sees**: after a kill, the next turn in that conversation starts a fresh SDK conversation (Tomo's own transcript is untouched; the model loses the live context). With a fault instead, nothing: the link store keeps the key `unpersisted` and stores the id again at the next turn's completion, now a single save (findings: "a failed second save throws, and the caller's retry … links it").
- **Exact conditions**: the SDK reports an id other than the linked one for an existing conversation without the planned-id correction applying (the `"differs"` and `"owed"` paths of `SessionLinkStore.storeLink`); and the daemon dies (crash, `kill -9`, power loss) in the microseconds between two consecutive atomic writes of a few KB.
- **Fix**: retire and relink in one `saveRegistryAs` for every entry, as the parked-links branch of `setSdkSessionId` already does.
- **Tests**: registry crash and faults (`mixed` at the second save's points); findings `R1`.

### R2: an expired SDK file whose delete fails is forgotten with its entry

- **Sequence**: `cleanupExpiredLocked` deletes each expired entry's SDK file, logs a warning if `unlinkSync` throws, then records the stems and forgets every expired entry anyway. `existsSync` returning false on an error skips the delete the same way. No later start knows the file exists.
- **Owner sees**: nothing. A conversation the log said "will be deleted in 30 days" stays on disk indefinitely, in the SDK's directory.
- **Exact conditions**: a retired entry past its 30 days at a start, and its `<id>.jsonl` cannot be deleted: an immutable flag (`chflags uchg`), an ACL that denies delete, or an SDK directory the daemon cannot write. A root-owned file in a writable directory is deleted normally.
- **Fix**: keep the entry (and its ledger stem) when the delete failed with anything but ENOENT; the next start tries again.
- **Tests**: registry crash and faults (`forgot:`, `expired-kept:` at `unlink:session` and `exists:session`); findings `R2`.

### R3: a re-key whose `existsSync` of the transcript fails moves nothing

- **Sequence**: `transcriptFamilyMoves` tests the legacy transcript with `existsSync`, which returns false on any error. The family is not moved; the notes and the registry are re-keyed; the retry finds the key already migrated and does nothing.
- **Owner sees**: the conversation continues under the owner key with an empty history; the old file stays under its legacy name, not deleted, reachable only by hand.
- **Exact conditions**: a legacy per-channel DM adopted into the owner's key (installs from before v0.10.0, once), and `stat` of that one file failing (`EIO`, `EACCES`) at that moment.
- **Fix**: take the family from the directory listing (`TranscriptFiles.dirNames`, which throws on anything but ENOENT) rather than `existsSync`.
- **Tests**: registry crash (`unreadable-transcript` at one `exists:transcript`); findings `R3`.

### R4: with a bookkeeping change unsaved, a failed in-place link change stays in memory

- **Sequence**: a failed bookkeeping save sets `dirty` and keeps its change in memory. A link change that then throws does not re-read the file (`mutate` skips it while `dirty`, to keep the bookkeeping). The mutators that change entries in place keep their change: `setSdkSessionId`, `clearSdkSessionId`, `retireSdkSessionId`, `migrateSessionKey`. `replaceSdkSessionId` and `switchRuntimeLink` (and the parked-links branch of `setSdkSessionId`) swap a copy in and restore the previous array on a throw, so they are not affected. The next successful save publishes what stayed.
- **Owner sees**: for a link set after a turn, nothing: the id answered is the SDK's real one, and the link store retries it. For `/new` (`clearSdkSessionId`), the command fails before its confirmation, yet the next turn starts a new conversation, and the next successful save makes that permanent; without the earlier bookkeeping failure the same throw leaves the old conversation linked. `src/sessions/AGENTS.md` says this path "never answers from an unsaved change"; that holds only while nothing is `dirty`.
- **Exact conditions**: two consecutive registry write failures, the first on the message path.
- **Fix**: state the exception in `src/sessions/AGENTS.md` (S), or give the in-place mutators the copy-and-restore of `saveRegistryAs` (M).
- **Tests**: findings `R4` (both cases).

### C1: a recurring job disabled while it runs keeps a next run

- **Sequence**: `setEnabled(false)` clears `nextRunAt`; `markRun` at the run's end sets it again without looking at `enabled`.
- **Owner sees**: list and detail views (`tomo cron list`, the web) show a next run for a disabled job. Enabling it recomputes the slot, and the scan skips disabled jobs, so nothing fires.
- **Fix**: `markRun` leaves `nextRunAt` null on a disabled job.
- **Tests**: cron interleave (`ghost-next:hourly` for a disable from the claim to the outcome); findings `C1`.

### Notes

- **N1**: each start killed inside a recovery from `.bak`, between the `.corrupt-` hard link and the rename, leaves one more name for the bad file. Harmless (hard links, no space).
- **N2**: `clearSdkSessionId` on a metadata-only stub keeps the stub when the ledger cannot record its stem (by design: forgetting first would make the stem adoptable), and returns normally; `tomo config sessions` prints that it cleared.
- **K1s**: a lost `/summon` (above) heals at the group's next message.
- **N3**: an owner report that was delivered and whose acknowledgement write was then killed or failed is sent again later: at least once, by design (each acknowledgement on its own, `reportToOwnerIfDue`). The owner reads the same interrupted runs twice.

## Questions and trade-offs

- **Q1: a registry lock that cannot be created.** `mutate` and `save` run unlocked when the lock dir's `mkdir` fails with anything but a held lock, so the save reports the real error. If the mkdir fails and the save succeeds (a transient fault), another process's change in between is lost (findings `Q1`). A lasting fault makes the save fail anyway, so the fallback buys nothing there. Recommended: a link change refuses (throws) when the lock cannot be created, as it does on a timeout; bookkeeping skips.
- **Q2: a run claimed before the owner removed or disabled the job still runs once.** Group turns and summoned turns already give the claim back while they wait in the queue and re-claim it with `dueBy` when they start (`enqueueCronTurn`, `runGroupBackgroundTurn` in `background-turns.ts`), so a removal or disable meanwhile wins. Only the plain DM path holds the claim through the wait, which can be minutes behind a long turn. Recommended: extend give-back-and-re-claim to the DM path.
- **Q3: durability of `pauses.json` and `summons.json`.** They are written without `fsync`: a power loss after the rename can leave 0 bytes, which reads as unreadable (P1 for pauses). Recommended: write them with `fsync: true` as the registry does (a few hundred bytes, rare writes), and tell the owner when `pauses.json` is unreadable at start.

## Mutation check

42 mutants of the slice, each applied alone to a scratch copy and run against the new tests and the existing tests of the slice (46 files: `session-*`, `session-registry-*`, `cron-*`, the file lock, fs-utils, durable rewrites, the ledger, the pause and summon stores, pending notes, agent cron, the router, owner migration, commands, the `db` CLI, the cross-process lock test). "Killed" means a sweep failed on a violation of its own; "findings" a single run in `store-findings.test.ts`; "pin" a pinned finding's label list; "shape" a label list naming a point the mutant removed.

| Mutant | New tests | Existing |
|---|---|---|
| link without retiring the old link (M01); stub not upgraded in place (M02); cleanup ignores a shared id (M03); cleanup forgets when the ledger failed (M04); cleanup expires early (M05) | killed | killed |
| failed link change not re-read (M07); no `.bak` after a link change (M08); recovery renames the bad file away (M09); a read error reads as empty (M10); no `.bak` seeded (M14) | killed | killed |
| cleanup ignores parked ids (M37); retire drops parked links (M38) | killed | killed |
| atomic write in place (M16); no temp sweep at start (M18); lock dir left on release (M19) | killed | killed |
| unreadable keyed file written (M20); wrong-shape rows dropped (M21) | killed | killed |
| cron mutation outside a transaction (M23); markRun leaves the token open (M24); interrupted one-shot re-armed (M25); due-scan before recovery (M26); no run token (M27); report acknowledged unsent (M31); no rollback (M34); recovery leaves the token open (M36) | killed | killed |
| the import records no digest (M39); recovery marked done although it failed (M41) | killed | killed |
| failed bookkeeping save not marked dirty (M12); 0-byte registry with history starts empty (M11); corrupt keyed file reads as empty (M22) | killed (findings) | killed |
| outcome retried in a loop within a tick (M28); a summon's activity never saved (M42) | killed (findings) | survived |
| disabling keeps the next run (M30); `markStarted` claims a job no longer due (M35) | killed (pin: `ghost-next`, `ran-disabled` at new labels) | killed |
| a lock that cannot be created refuses, Q1 fixed (M15); no forced re-read under the lock (M06) | killed (pin) | survived |
| atomic write without `fsync` (M17) | shape | killed |
| `save` publishes unlocked when the lock is held (M13); a link change goes ahead unlocked on a lock timeout (M40) | survived | survived |
| finished one-shot not deleted (M29); a stale run never skipped (M32); `jobs.json` imported again over the table (M33) | survived | killed |

Why the rest survive:

- **M06, equivalent in practice**: every save is a rename, so the inode in the stat cache changes and the next load re-reads anyway; the forced re-read guards a same-inode edit (an editor writing in place), which no actor here makes.
- **M13, unreachable from a mutator**: inside `mutate` the lock is already held (re-entrant), so `save`'s own lock never times out; only `migrateOldFormat`'s save from `load` reaches it, and no test runs that path.
- **M40, equivalent**: the change runs unlocked, then `save` takes the lock itself and refuses on the same timeout, and the failed change is dropped from memory; the file and the answer are the same as refusing first (findings: "a registry lock held by a live process past the timeout").
- **M17, power loss** (fidelity 1): `fsync` is a point that flushes nothing.
- **M29, M32, policy, not an invariant here**: a finished one-shot kept disabled, or a stale run fired late, breaks no code of this checker; `cron-store.test.ts` and `cron-stale-one-shot.test.ts` hold them.
- **M33, equivalent under a crash**: the import after a crash reads the same file and writes the same rows; losing a change needs another process to edit between the import's commit and the placeholder, which no run places.

## Gaps not covered

In order of value:

1. Power loss (fidelity 1): the registry's and the keyed files' durability, SQLite's WAL under `synchronous=FULL` with `fullfsync`.
2. The sub-session store.
3. Two processes inside a lock or a transaction at once (fidelity 2): held by the real-process lock tests only.
4. The link store and the commands around these stores, beyond the findings' single runs.
5. Kills during a kill's own recovery (depth 2), run for transcripts but not here; a fault during the cron recovery itself is covered (the first tick after a crash mid-run).
6. The migration from `_sdk_sessions.json` (the one path where `save` meets a held lock, M13).
