# Transcript rewrites: invariants

This file covers every code path that rewrites a session's JSONL file in place, and what each keeps true when the process dies, a write fails, or another process writes the same file meanwhile:

- the SDK's session file (`<sdk dir>/<id>.jsonl`): the chain-checked compact and rollup (`compactSessionChecked` → `compactSessionGated` → `commitRewrite`, `src/lcm/compact.ts`, `chain-check.ts`), the prune (`prune-tools.ts`), the re-link at resume (`relink.ts`), the usage cap (`stale-usage.ts`), the empty-text repair before resume (`src/sessions/repair.ts`), and forced compaction, which runs them in turn (`force-compact.ts`);
- Tomo's own transcript (`<sessions dir>/<stem>.jsonl`): the monthly rotation (`src/sessions/transcript-rotator.ts`, `transcript-rotation.ts`);
- what they share: the atomic write (`writeFileAtomicSync`, `refuseIfReplaced`, `src/fs-utils.ts`), the late-append reads and the post-rename drain (`src/lcm/transcript-io.ts`), the archive append under the archive lock (`archiveEvents`, `src/sessions/archive-lock.ts`), the reload trigger (`appendCompactTrigger`).

For each invariant it says where the code keeps it, which test holds it, and what the owner sees when it breaks. It is written from the code; when the two disagree, the code is right and this file needs a fix.

Out of scope: `/rewind`, `/new`, the image strip of an archive (`archive-image-strip.ts`), and every `fs/promises` path (why: Gaps not covered).

## The harness

`tests/helpers/rewrite-harness.ts` runs the real rewriters on a real temp directory, with the SDK's real loader (`getSessionMessages`) reading the result. `tests/helpers/rewrite-fs-seam.ts` replaces `node:fs` for the modules under test (the test file mocks `node:fs` and `src/sleep.js` with it; the SDK in `node_modules` keeps the real fs) and fakes `Date`.

Every synchronous fs call the operation makes is a **point** (a `*Sync` call the seam has no wrapper of its own for too, named after the call, so a call the code starts making is not invisible), named `<op>:<role>` (`rename:session`, `write:archive`, `mkdir:verify`, `appendFile:trigger`...). A write point is one that changes the disk. `sleep:clock` (the splice and drain waits) and `load:loader` (the chain check's await) are points too: the only places another actor's work can land inside an operation. At a point the seam can:

- **kill** the process just before or just after the call: the call (and every later one of that actor) throws, its fds close, its locks are left with a dead owner pid, the next step runs two hours later;
- **fail** the call with `ENOSPC` (also torn: half the bytes written first), `EIO` or `EACCES`; a read point with `EIO`;
- run another actor first: the SDK appending a whole line (`append`); a write through an fd opened before the rename, landing at a later point (`held`; `held-raw` with a line that does not parse); half a line now and the rest at a later point, at the end, or never (`partial`); a second rewriter run whole (`{ rewriter }`).

`enumerate` records a dry run's points, then runs once per point: every point, none sampled. `interleave` places each actor at every point where it can make a difference. `enumerateDepth2` kills the operation just after each write point, then kills the retry just after each of its own. After each run comes the recovery a real install runs next: the resume's relink and repair, the staging sweep of the next compact, the store's temp sweep at start, and the operation again. Then `tests/helpers/rewrite-checker.ts` compares what is on disk with what was there and what was appended, and names each violation with a stable code. Rotation has its own scenario (`rewrite-rotation.ts`) and checker (`checkRotation`).

| Code | Meaning |
|---|---|
| `lost:<key>` | A record (by uuid; type and timestamp for one without) that was in the file or was appended while it ran is in neither the session nor the archive. A pre-prune snapshot copy counts as archived only for a compact, and only for a record with a uuid (the compact's dedupe is by uuid). Rotation: by `seq`, in no file. |
| `lost-raw:<n>` | The n-th unparseable line is not in the session byte for byte. |
| `lost-partial` | An unfinished line another writer left at the end is gone. |
| `dup:<key>`, `archived-twice:<key>` | A record twice in the session (rotation: in two files), or twice in the archive. |
| `stale:<key>` | A compact's block is in the file and so is a record of its range. |
| `summary-dup` | Two blocks with the compact's tag. |
| `no-superseded` | A block was replaced by a rebuild with its tag and is not in the archive as `_superseded`. |
| `altered:<key>:<what>` | A kept record changed beyond its rewriter's own change: any top-level field, any `message` field (`message.usage`, `message.model`...), its content (prune: stubbed results and `toolUseResult`; cap: `tomoUsageCapped` and `message.usage`; repair: an empty text block filled). |
| `pruned-unkept:<key>` | A prune stubbed a record and its pre-prune snapshot does not hold it as it was. |
| `reparented:<key>`, `dangling:<key>` | A kept record's parent changed to anything but a block; its parent was in the file and is gone. |
| `order:<a>:<b>`, `raw-moved:<n>` | Kept records out of order; an unparseable line not between the same kept neighbours as before. Rotation `order:<file>`. |
| `misfiled:<seq>` | A transcript record in the wrong month's file. |
| `chain-summary`, `chain-leaf` | The SDK's loader resumes without the new block, or not from the newest conversation record. |
| `torn-session`, `missing-session` | The session ends in bytes no writer left unfinished; the file is gone. Rotation `torn-transcript`, `missing-transcript`. |
| `orphan-tmp`, `orphan-verify`, `lock-left` | A staging file, a chain-check project dir or a rotation lock left once recovery has run. |
| `tmp-left` | A staging file in the SDK dir right after an operation that was not killed returned: a process that lives removes its own. |
| `no-trigger` | A compact or prune published, and no reload trigger is on disk. |
| `false-ok`, `false-fail` | A compact said it published and did not; an operation said it failed (refused or threw) and its rename had completed. |
| `threw` | An operation whose contract says it never throws threw: the relink and the repair, which run in `prepareResume`. |
| `nondeterministic:<i>` | A run fired at another point than its dry run reached there. |

`tests/transcript-rewrite-checker.test.ts` tests the checker both ways: each code on a hand-made trace that breaks one invariant, and none on the same trace intact.

The runs and their pinned codes:

| File | What |
|---|---|
| `transcript-rewrite-crash.test.ts` | Each scenario: kill before and after each write point; ENOSPC (whole and torn), EIO, EACCES at each write point; EIO at each read point |
| `transcript-rewrite-interleave.test.ts`, `-interleave-others.test.ts` | Each scenario against an appender, a held write (also of an unparseable line), a split line, and each second rewriter, at every point |
| `transcript-rewrite-rebuild.test.ts` | A rollup over a day that already has its block (the rebuild path, `_superseded`): kills, faults, placements |
| `transcript-rewrite-depth2.test.ts` | Compact and prune, killed, then killed again in the retry, every pair |
| `transcript-rewrite-force.test.ts` | Forced compaction under every kill and fault, with appends; and its stop on a lasting archive failure |
| `transcript-rewrite-findings.test.ts` | One run per finding, with what the files hold afterwards (`pinnedRewrite("F…")`) |
| `transcript-rewrite-seam.test.ts` | The seam itself: a call it has no wrapper for is a point, killed and failed like any other |

### Harness fidelity: what it does not model

Ranked by how much each could hide.

1. **Power loss.** A kill keeps every completed write; `fsync` is a point but flushes nothing. Whether the archive is on disk before the session is renamed (the reason for `durable: true` and `fsync: true`) is therefore not tested here; mutants that drop either survive. `tests/durable-rewrites.test.ts` covers the call order.
2. **Atomic insertion.** Another actor's work runs whole between two of the operation's calls. A real appender's `write` can interleave with a read inside one call, and a second rewriter runs concurrently, not as one block. A second rewriter is deferred while the first holds the archive lock (it would block there), so the lock's own exclusion is assumed, not tested.
3. **One process.** All actors share one pid, so lock re-entry (`heldLocks`) and stale-lock judgement by pid are simulated: a killed actor's lock records are rewritten to a dead pid.
4. **The SDK.** Its loader reads with the real fs, outside the seam; its own appends are modelled as single `appendFileSync` calls of one line. An orphan CLI's writes are the `held` and `partial` placements.
5. **Size.** The fixture is small (records before the compacted day, the day, a fresh tail): the archive dedupe's 4 MiB / 5000-line tail window, and multi-chunk reads and writes, are never reached.
6. **The daemon.** Reservations (`CompactReservations`), the live session's reload, and `lcm_prune`'s path through the MCP tool are not in the harness; the second-rewriter runs are what an ungated run meets.

## Invariants

| Id | Invariant | Where the code holds it | Test |
|---|---|---|---|
| TR1 | No record is lost: everything in the file, or appended while a rewrite runs, ends in the session or (a compact's range, a prune's originals when it is given an archive) in the archive. A prune's stub is checked against its snapshot (`pruned-unkept:`). | Snapshot through an fd held to the rename (`readWholeFileFromFd`); late splice before the rename (`spliceLateAppends`, `readLateAppends`); refusal on a line still in flight; archive before publish; tmp + rename; post-rename drain (`drainOldInodeAfterRename`; rotation `spliceAppendsSince` twice) | crash, interleave, depth2, force (F1, F5, Q1 are the exceptions) |
| TR2 | An unparseable line is kept, byte for byte, where it was. | `parseJsonl(…, { preserveUnparseable: true })` + `serializeJsonlRecord`; late reads and the drain parse the same way; repair refuses instead (Q3) | every run (`lost-raw:`, `raw-moved:`); `held-raw` for the drain |
| TR3 | No record is duplicated, in the session or the archive. | `seenLateUuids` in splice and drain; `archivedUuidsInTail` dedupe; rotation `isAfterMessage` | every run; depth2 (F4 is the exception) |
| TR4 | A kept record changes only by its rewriter's own change, and keeps its order; a rebuilt block's predecessor is archived as superseded. | Records re-serialized as parsed; each rewriter's single mutation; `supersededRecords` | every run (`altered:`, `order:`); rebuild (`no-superseded`) |
| TR5 | The SDK resumes the rewritten file from its newest record, through the block; no kept record's parent is gone. | The chain-check gate (`compactSessionChecked`, published only if the loader sees block, older blocks and tail); re-parenting in splice and drain; `relinkCompactOrphans` at resume | every run (`chain-*`, `dangling:`, `stale:`) |
| TR6 | A rewrite never undoes another's publish. | `refuseIfReplaced` before the rename; `pathStillOnInode` after the gate; rotation's lock and inode checks | second-rewriter runs, through their effects only: a lost or duplicated record (TOCTOU: Q4) |
| TR7 | A published compact or prune leaves the reload trigger; an operation reports what it did. | `appendCompactTrigger` after the drain; refusals before any rename | crash runs (F2, F3 are the exceptions) |
| TR8 | A failure before the rename leaves the session as it was and says so; a rewriter that must not throw reports instead. | Archive failure returns a refusal; `writeFileAtomicSync` unlinks its temp on a throw; the repair and relink return an error | fault runs (no `false-ok`, no loss, no `threw`; F7 is the exception) |
| TR9 | A retry after any crash converges: one block, the range archived once. | Archive dedupe; `resolveBlockRange` finds a done range | depth2 |
| TR10 | Nothing is left behind once recovery has run. | Temp cleanup; `sweepStaleStagingFiles` at the next compact (1 h); `sweepStaleTempFiles` at store start; verify dirs swept by marker; locks released or taken over when stale | every run (`orphan-*`, `tmp-left`; F6, N1 are the exceptions) |
| TR11 | Rotation puts each transcript record in exactly one file, its month's. | Archives appended durably before the rename, dedupe by the archive's last record; splice before and after the rename; lock and inode checks | rotation runs (F5, Q1 are the exceptions) |
| TR12 | Forced compaction stops: a rewrite that keeps failing is not retried in a loop. | A refused rewrite ends the rounds (`stopped`) | force: one summary call, three archive attempts, then stop |

## Write points

The compact's dry run (a daily rollup of day 1, 45 points, 21 writes), and what a kill just before or after each one leaves. Every row was run.

| Points | Writes | A kill there leaves |
|---|---|---|
| 9–13 | The chain check's sibling project dir: `mkdir`, the marker, the staged file, `rm` | The session untouched. Killed between `mkdir` and the marker: an empty verify dir nobody removes (F6) |
| 19–30 | The archive append: lock dir prepared and renamed in, `open`, `write`, `fsync`, dir `fsync`, lock removed | The session untouched; the range in the archive, or part of it after a torn write: the retry archives what is missing (dedupe by uuid), and its append starts with a newline, so the fragment stays one bad line. The retry archives nothing twice (dedupe) and the lock, its owner dead, is taken over |
| 32–34 | The staging file: `open`, `write`, `fsync` | The session untouched; a `<id>.jsonl.<pid>.<uuid>.tmp` the next compact sweeps after an hour |
| 37 | `rename:session` | Before: as above. After: the compacted file, no trigger (F2) |
| 38, 40 | `chmod` after the rename, dir `fsync` | The compacted file, no trigger (F2). A fault in `chmod` throws: F3 |
| 41–43 | The drain: `fstat`, `read`, 5 ms waits | The compacted file, no trigger; a write that reached the old inode and was not yet drained is lost (F3 for a fault, Q1 for a kill) |
| 44 | `appendFile:trigger` | Before: no trigger (F2). After: done |

The prune (17 writes) has the same shape without the chain check: the pre-prune snapshot archive (6–17), staging (19–21), `rename` (24), `chmod` and dir `fsync` (25, 27), drain, trigger (31). The relink and the cap (6 writes each) stage, rename, `chmod`, dir `fsync` and drain, with no archive and no trigger. The repair (7 writes) copies the file to `<id>.jsonl.repair.bak`, stages and renames: no late splice, no drain (F1). Forced compaction (64 writes) is a prune, two chain-checked compacts and a cap, then removes the trigger. Rotation (15 writes) takes the rotation lock, appends each earlier month to its archive durably, writes the temp, splices appends, checks lock and inode, `fsync`s and renames, drains, and releases the lock.

## Findings

Ranked by severity times likelihood for one owner on one Mac. Each is pinned in a test (`pinnedRewrite("F…")`); when a fix makes that test fail, update this section and flip the pin. Likelihoods are estimates, not measurements.

| Rank | Finding | Severity | Likelihood | Fix size |
|---|---|---|---|---|
| 1 | F1: the repair before resume can lose a record another process appends during it | Medium | Very low | S |
| 2 | F2: a published compact or prune can leave no reload trigger | Low | Very low | S |
| 3 | F3: a failure after the rename throws as if nothing was published, and skips the drain and the trigger | Low | Very low | XS |
| 4 | F4: two ungated compacts of one range can archive it twice | Low | Very low | XS |
| 5 | F7: the repair before resume throws out of `prepareResume` on a failed backup copy or read | Low | Very low | XS |
| 6 | F5: rotation drops an unfinished last line | Low | Very low | S |
| 7 | F6: a kill between the verify dir's `mkdir` and its marker leaves the dir for good | Trivial | Very low | XS |

### F1: the repair before resume can lose a record another process appends during it

- **Sequence**: `repairSdkSessionFile` reads the whole file (`readFileSync(fd)`), fills empty text blocks, copies the file to `.repair.bak`, and renames the rewrite in with `refuseIfReplaced`. Unlike every other rewriter it has no late-append splice and no post-rename drain. A line appended between its read and its rename is renamed over; a write through an fd opened before the rename lands on the old inode.
- **Owner sees**: the model loses one record of the session (a user message or a reply) from its context after the resume. The Tomo transcript still has it; the `.repair.bak` copy has it only if the append came before the copy.
- **Exact conditions**: all of: (1) the file has an empty text block (the repair writes nothing otherwise; these come from a resume across providers); (2) the file has no unparseable line (else the repair refuses, Q3); (3) another process writes that SDK file in the repair's few milliseconds. `prepareResume` runs before the manager opens the key's live session, so the daemon's own CLI for that key is not running: the writer is an orphan CLI of a daemon that died, or the owner's own `claude --resume` in a terminal. No lock or reservation covers it; the inode check catches only another rename.
- **Fix** (S): read through `readWholeFileFromFd`, splice with `readLateAppends` (refusing on a partial line), and drain after the rename, as the cap does.
- **Tests**: findings `F1` (an append before the rename, a held write after it); interleave-others, repair `append`, `held`, `partial`.

### F2: a published compact or prune can leave no reload trigger

- **Sequence**: the trigger is appended after the rename, the dir `fsync` and the drain. A process killed after `rename:session` and before `appendFile:trigger` leaves the new file and no trigger. An `appendFile` that fails (`ENOSPC`, `EIO`, `EACCES`) only logs a warning, and the run reports success. The retry cannot help: the range is already compacted, so it does nothing and writes no trigger.
- **Where it can happen**: `lcm_rollup` and `lcm_prune` run inside the daemon (its MCP server is `createSdkMcpServer`, `src/mcp/claude-server.ts`). A kill there kills the daemon and its live session with it, and the restart resumes the compacted file from disk: no trigger is needed, so the kill case is harmless in the daemon. The kill case is reachable only from an out-of-process `tomo lcm` (a rollup, `compact` or `prune` from the CLI), for example when the owner stops a Bash call that runs it. Inside the daemon only the failed trigger append reaches F2.
- **Owner sees**: the live session goes on with its pre-compact context; nothing says so. After a killed `tomo lcm`, its reservation also stays in `rewriting` for 30 minutes (`COMPACT_RESERVATION_REWRITE_SAFETY_MS`, `compact-reservations.ts`): meanwhile background launches are denied and rollups return `already-pending`. Then it is released, since no trigger is on disk. The compaction takes effect at the next idle close or restart (the resume reads the file; its CLI's appends parented on removed records are re-linked), at the next compaction that writes a trigger (a nudge to compact again), or at forced compaction (`lcm.forceCompactAtPct`, 95 by default). Until then the context keeps growing.
- **Exact conditions**: either a `tomo lcm` process killed in the window between the rename and the trigger (a `chmod`, a dir `fsync` and at least two drain passes 5 ms apart, so about 10 ms), or, in or out of the daemon, the 30-byte trigger append failing after the staging write succeeded (the disk filling in between, or a failing disk).
- **Likelihood**: very low. The kill needs an owner who stops a CLI rewrite inside a 10 ms window; the failed append needs the disk to fill in the milliseconds between two writes to the same directory.
- **Fix** (S): have the daemon reload a session on a rewriter's successful `finish` report (`CompactReservations.finish` from the CLI's `approveRewrite` answer, and `finishCompact` on the tool path) when the session file changed since the reservation, whatever the trigger says. Writing the trigger before the rename is not safe: a turn starting in the gap consumes the trigger and resumes the old file, so the compaction is missed the same way; and a rename then refused (another rewrite published, the chain check failed) leaves a trigger whose consumption marks a compaction that did not happen (`onCompacted`, `noteCompacted` in `context-nudger.ts`).
- **Tests**: findings `F2`; crash runs (`no-trigger` at `rename`, `chmod`, `fsync:dir`, `appendFile:trigger`); depth2; rebuild.

### F3: a failure after the rename throws as if nothing was published

- **Sequence**: in `writeFileAtomicSync`, `chmodSync(path, mode)` runs after the rename, inside the `try` whose `catch` deletes the (already renamed) temp and rethrows. In the drain, `fstatSync` and `appendFileSync` are not caught either. So a failure there throws out of `commitRewrite`: no drain, no trigger, and the caller reports a failure for a rewrite that is on disk (`false-fail`).
- **Owner sees**: "compact failed" (or the prune tool's error) while the block is in place; no reload (F2's effect); a write that reached the old inode before the drain would have read it is lost.
- **Exact conditions**: `chmod` on the session file failing right after a rename succeeded in the same directory (the file is the owner's; practically only `EIO`), or an `EIO` on `fstat` of an open fd. A failing disk.
- **Fix** (XS): `chmod` the temp before the rename; catch in the drain and report, since the publish has happened.
- **Tests**: findings `F3`; crash runs (`false-fail` at `chmod:session`, `fstat:session`).

### F4: two ungated compacts of one range can archive it twice

- **Sequence**: `archiveEvents` reads the archive's tail for dedupe (`archivedUuidsInTail`) outside the archive lock, then appends under it. A second compact of the same range that archives between the first one's read and its append makes the first one append the range again. The first then refuses at the rename (the second published), so the session is right; the archive holds the range twice.
- **Owner sees**: `search_archive` and `tomo lcm search` show those messages twice. Nothing is lost.
- **Exact conditions**: two compacts of one session at once with no daemon to serialize them: no daemon running (`approveRewrite` proceeds on `no-daemon`), or `--no-daemon-check`. The daemon's reservation refuses a second rewrite of a key (`already-pending`). It breaks the root rule that a read-modify-write holds its lock.
- **Fix** (XS): read the tail inside `withArchiveLockSync`.
- **Tests**: findings `F4`; interleave, compact against a second compact (`archived-twice:` at the four points between the read and the lock); rebuild, at `read:archive` too (the tail's size was taken before the second append).

### F5: rotation drops an unfinished last line

- **Sequence**: rotation reads complete lines only (`readCompleteLinesFromFd`), and neither waits for nor refuses a partial last line, as the SDK rewriters do. The rename then discards the fragment. A write whose second half arrives after the rename and drain goes to the old inode, so the whole message is lost.
- **Owner sees**: a fragment a dead writer left (unreadable either way) disappears; in the rarer case, one transcript message is missing from `/history`, search and recall. The model's context is the SDK file's, untouched.
- **Exact conditions**: an unfinished line at the end of the transcript when rotation reads it. A kill cannot leave one: the appender is `appendLinesSync`, one `write` call for one message, and a kill does not tear a write to a regular file. Only a short write (`ENOSPC` part way through) or a power loss can, then a rotation of that transcript. A line begun after rotation's last read and finished after its drain is Q1, as for the SDK rewriters.
- **Likelihood**: very low: a full disk or a power loss during a transcript append, then that transcript reaching the rotation size.
- **Fix** (S): treat a partial tail as the SDK rewriters do: wait briefly, then abandon the rotation, or carry the fragment over as the last line.
- **Tests**: findings `F5` (with the compact keeping the same line, for contrast); interleave-others, rotation `partial` begun at or before its last read (begun after: Q1).

### F6: a kill between the verify dir's `mkdir` and its marker leaves the dir for good

- **Sequence**: the chain check makes `<project dir>-lcm-verify-<hex>`, then writes its marker. `sweepStaleVerifyDirs` removes only dirs holding the marker, so an empty one stays.
- **Owner sees**: an empty directory under `~/.claude/projects/`, which Claude Code may list as a project.
- **Exact conditions**: a kill in the microseconds between the two calls.
- **Fix** (XS): sweep an empty dir with the exact name pattern too, or write the marker by renaming a prepared dir in.
- **Tests**: findings `F6`; crash and depth2 runs (`orphan-verify`).

### F7: the repair before resume throws out of `prepareResume` on a failed backup copy or read

- **Sequence**: `repairFromFd` (`src/sessions/repair.ts`) reads the file with `readFileSync(fd)` and copies it to `.repair.bak` with `copyFileSync`, both outside any `catch`: only the atomic write is in one. A failure there throws out of `repairSdkSessionForResume`, out of `prepareResume`, whose contract is "never throws for a repair that failed (logged)" (`claude-runtime.ts`), and out of `createLiveSession`.
- **Owner sees**: the turn that opened the session fails, and so does every later turn on that key while the fault lasts; the resume would otherwise have gone ahead with the unrepaired file.
- **Exact conditions**: the backup copy failing (`ENOSPC` on a full disk, only when the file has an empty text block to repair), or the whole-file read failing (`EIO`, a failing disk).
- **Fix** (XS): catch in `repairFromFd` (or around the repair in `prepareResume`) and report through `result.error`, as the atomic write's failure is.
- **Tests**: findings `F7` (the file is as it was); crash, repair: `threw` at `copyFile:session.bak` for every write fault and at `readFile:session` for a read fault, pinned as `F7`.

### Notes

- **N1**: a prune, relink, cap or repair killed while staging leaves its temp file until a compact in that directory sweeps it (after an hour). Depth2 shows it when the retry dies after the recovery's sweep. Harmless.
- Orphaned `.lock.<pid>.<token>` prepared dirs of a lock killed mid-acquire are never swept. Harmless.

## Questions and trade-offs

- **Q1: the drain's residual window.** A write through an fd opened before the rename that lands after the drain's last read (two quiet passes, about 10 ms), or a line whose first half precedes the last splice read and whose rest comes after the drain, is lost. Every rewriter documents this (rotation: "a microsecond window only a shared lock would close"). The SDK appends one line per `appendFile` call (open, write, close), so the window needs a writer descheduled between its `open` and `write` for longer than the drain. Recommended: keep it; a shared lock with the SDK is not available. Pinned (`Q1`) so a change shows.
- **Q2: `lcm_prune` keeps no copy of what it stubs.** The MCP tool passes no `archivePath` (`src/mcp/lcm-tools.ts`); the CLI archives only with `--channel-key`; forced compaction always archives. The stubbed tool results are gone for good. Recommended: archive, on every non-dry-run prune, only the records it stubs, as they were. A whole-file snapshot grows the archive by the full session at each prune and fills the archive dedupe's 4 MiB tail window with copies, pushing out the records the dedupe needs.
- **Q3: the repair refuses a file with any unparseable line.** That keeps TR2, but the empty text block it exists to fix stays, and the resume goes ahead with it (the error is only logged). Recommended: carry unparseable lines through as the other rewriters do (`preserveUnparseable`), in the same change as F1's fix: both rework the repair's read and write.
- **Q4: between `refuseIfReplaced` and `renameSync`.** A rename by another process in that gap is overwritten. In the second-rewriter runs this never loses a record (the other rewrite's removals are archived, its additions recomputable), and the daemon's reservations keep rewriters apart. Recommended: accept; closing it needs a compare-and-rename Node does not offer.
- **Q5: compact counts the pre-prune snapshot as its archive.** Forced compaction prunes first; its compact then finds every range record in the snapshot (by uuid) and archives nothing new, and search reads snapshot lines as archived. Correct today, but the snapshot then carries the originals' only copy without `_archived` marks. Recommended: keep, and state it in `archiveEvents`'s header.

## Mutation check

48 mutants of the slice, each applied alone to a scratch copy and run against the new tests and against the existing tests of the slice (37 files: lcm, sessions, transcript, fs-utils, the force compactor, the live-session manager). "Shape" means the new tests failed only because the mutant removed points (a run-count floor, a pinned label that names a point the mutant deleted), not on a violation.

| Mutant | New tests | Existing |
|---|---|---|
| compact: no refusal on a line in flight; drops late appends; no archive; ignores an archive failure; no inode check at the rename; no drain; no trigger; no archive dedupe; drops unparseable lines | killed | killed |
| compact: strips `message.usage` from kept records; archives no superseded block; drops the records before its range | killed | killed |
| compact: no wait for a line in flight (refuses more) | killed | survived |
| compact: late appends parented on a removed record not re-pointed | killed | survived |
| drain: no re-pointing | killed | killed |
| drain: drops an unparseable line | killed | survived |
| late read: cursor past a partial line; drops unparseable lines | killed | killed |
| whole-file read never reports a partial line | killed | killed |
| atomic write: no pre-rename check; no temp cleanup on a throw | killed | killed |
| atomic write: `chmod` the temp before the rename (F3's fix) | killed (F3's pins flip) | survived |
| prune: renames over a line in flight; drops late appends; no trigger; ignores a snapshot archive failure; archives no snapshot | killed | killed |
| prune: no drain; drops `last-prompt` lines | killed | survived |
| relink: renames over a line in flight | killed | killed |
| relink: no drain | killed | survived |
| cap: renames over a line in flight; drops late appends; no drain | killed | survived |
| rotation: no drain; no archive dedupe | killed | killed |
| compact archive not fsynced | shape | killed |
| compact archive append without the lock | shape | survived |
| drain stops after one pass | shape | killed |
| relink: no inode check | shape | survived |
| rotation: no splice before the rename; no inode check | shape | killed |
| repair: no backup copy; no inode check | shape | killed |
| compact: no inode check after the async gate | survived | killed |
| staging sweep ignores age | survived | killed |
| rotation: no lock check before the rename | survived | killed |
| chain check always passes | survived | killed |

The new tests kill 36 of 48 on a violation; the existing ones kill 36. Why the new tests miss the last twelve:

- **Equivalent in a model without time or power loss**: the `fsync`s, the drain's second quiet pass, and rotation's splice before the rename (its drain after the rename reads from the same cursor and carries those lines over).
- **Exclusion the harness assumes**: the archive lock and rotation's lock (a second actor runs whole, never inside another's critical section; fidelity 2), and the sweep's age test (no staging file is in flight while a sweep runs).
- **Covered twice**: the inode check after the gate (the one at the rename refuses the same case; the archive append in between is deduped). TR6 is checked only through its effects, a lost or duplicated record; a mutant that undoes another rewrite without losing a record (relink's and repair's inode checks) goes unseen. The repair's backup copy is a file no check reads.
- **Never exercised**: the chain check refusing. Every rewrite here produces a valid chain; `tests/lcm-chain-contract.test.ts` holds that check.

## Gaps not covered

In order of value:

1. Power loss: what is on disk when the machine stops, as against a kill, which keeps every completed write (fidelity 1). The most valuable remaining gap: the `fsync`s and the archive-before-rename order are held only by `tests/durable-rewrites.test.ts`'s call order.
2. The archive dedupe window (4 MiB, 5000 lines) and multi-chunk reads and writes.
3. The daemon side of the trigger: `reloadDueBeforeTurn`, reservations, `finish` (F2's fix lands there).
4. `fs/promises` paths.
5. Two live daemons: the pid file prevents it.

Judged not worth a harness:

- `/rewind`: it rewrites no JSONL file of Tomo's; the SDK's `forkSession` writes a new one and `deleteSession` removes one.
- `/new`: a registry change; no session file is rewritten.
- The image strip: it rewrites an archive, not a live session, under the same archive lock the compact takes, so its only race is the lock's own exclusion, which the harness assumes.
