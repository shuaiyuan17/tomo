# Transcript rewrites: invariants

This file covers every code path that rewrites a session's JSONL file in place, and what each keeps true when the process dies, a write fails, or another process writes the same file meanwhile:

- the SDK's session file (`<sdk dir>/<id>.jsonl`): the chain-checked compact and rollup (`compactSessionChecked` → `compactSessionGated` → `commitRewrite`, `src/lcm/compact.ts`, `chain-check.ts`), the prune (`prune-tools.ts`, which archives the records it stubs), the re-link at resume (`relink.ts`), the usage cap (`stale-usage.ts`), the empty-text repair before resume (`src/sessions/repair.ts`), and forced compaction, which runs them in turn (`force-compact.ts`);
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
| `lost:<key>` | A record (by uuid; type and timestamp for one without) that was in the file or was appended while it ran is in neither the session nor the archive. An unmarked whole-file copy in the archive (an older archive's pre-prune snapshot: no prune writes one) counts as archived only for a compact, and only for a record with a uuid (the compact's dedupe is by uuid). Rotation: by `seq`, in no file. |
| `lost-raw:<n>` | The n-th unparseable line is not in the session byte for byte. |
| `lost-partial` | An unfinished line another writer left at the end is gone. |
| `dup:<key>`, `archived-twice:<key>` | A record twice in the session (rotation: in two files), or twice in the archive. |
| `stale:<key>` | A compact's block is in the file and so is a record of its range. |
| `summary-dup` | Two blocks with the compact's tag. |
| `no-superseded` | A block was replaced by a rebuild with its tag and is not in the archive as `_superseded`. |
| `altered:<key>:<what>` | A kept record changed beyond its rewriter's own change: any top-level field, any `message` field (`message.usage`, `message.model`...), its content (prune: stubbed results and `toolUseResult`; cap: `tomoUsageCapped` and `message.usage`; repair: an empty text block filled). |
| `pruned-unkept:<key>` | A prune stubbed a record and the archive does not hold it as it was: an `_archived` record whose fields, its marks aside, are the original's exactly. An unmarked snapshot copy does not count. |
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
| `transcript-rewrite-crash.test.ts` | Each scenario: kill before and after each write point; ENOSPC (whole and torn), EIO, EACCES at each write point; EIO at each read point. The prune runs twice: on a fresh archive, and over one that already holds the original of a record it stubs (`PRUNE_OVER_ARCHIVE`, as a try killed between its archive append and its rename leaves it), where the dedupe read under the lock is in every run |
| `transcript-rewrite-interleave.test.ts`, `-interleave-others.test.ts` | Each scenario against an appender, a held write (also of an unparseable line), a split line, and each second rewriter, at every point; two prunes, also over an archive that already holds one of the originals |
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
6. **The daemon.** Reservations (`CompactReservations`), the live session's reload, and `lcm_prune`'s path through the MCP tool are not in the harness; the second-rewriter runs are what an ungated run meets. The checker's `no-trigger` reads the disk only: a rewrite inside the daemon whose trigger append failed is reloaded from memory (F2), which `tests/live-session-manager.test.ts` and `tests/lcm-mcp-tools.test.ts` hold.

## Invariants

| Id | Invariant | Where the code holds it | Test |
|---|---|---|---|
| TR1 | No record is lost: everything in the file, or appended while a rewrite runs, ends in the session or (a compact's range, the records a prune stubs as they were) in the archive. A prune's stub is checked against the archive (`pruned-unkept:`). | Snapshot through an fd held to the rename (`readWholeFileFromFd`); late splice before the rename (`spliceLateAppends`, `readLateAppends`, the repair too); refusal on a line still in flight (rotation: the pass is skipped or abandoned); archive before publish; tmp + rename; post-rename drain (`drainOldInodeAfterRename`; rotation `spliceAppendsSince` twice) | crash, interleave, depth2, force (Q1 is the exception) |
| TR2 | An unparseable line is kept, byte for byte, where it was. | `parseJsonl(…, { preserveUnparseable: true })` + `serializeJsonlRecord`, in every rewriter, the repair included; late reads and the drain parse the same way | every run (`lost-raw:`, `raw-moved:`); `held-raw` for the drain |
| TR3 | No record is duplicated, in the session or the archive. | `seenLateUuids` in splice and drain; `archivedUuidsInTail` dedupe, read under the archive lock with the append; rotation `isAfterMessage` | every run; depth2; a second compact at every point |
| TR4 | A kept record changes only by its rewriter's own change, and keeps its order; a rebuilt block's predecessor is archived as superseded. | Records re-serialized as parsed; each rewriter's single mutation; `supersededRecords` | every run (`altered:`, `order:`); rebuild (`no-superseded`) |
| TR5 | The SDK resumes the rewritten file from its newest record, through the block; no kept record's parent is gone. | The chain-check gate (`compactSessionChecked`, published only if the loader sees block, older blocks and tail); re-parenting in splice and drain; `relinkCompactOrphans` at resume | every run (`chain-*`, `dangling:`, `stale:`) |
| TR6 | A rewrite never undoes another's publish. | `refuseIfReplaced` before the rename; `pathStillOnInode` after the gate; rotation's lock and inode checks | second-rewriter runs, through their effects only: a lost or duplicated record (TOCTOU: Q4) |
| TR7 | A published compact or prune leaves the reload trigger; an operation reports what it did. | `appendCompactTrigger` after the drain; refusals before any rename; nothing after the rename throws (`writeFileAtomicSync` sets the mode on the temp; a failed drain logs an error and is reported as `drainIncomplete`); a failed trigger append inside the daemon is reported (`triggerMissing`) and reloaded from memory | crash runs (F2 is the exception, out of process); `compact.test.ts`, `lcm-mcp-tools.test.ts` for `drainIncomplete` |
| TR8 | A failure before the rename leaves the session as it was and says so; a rewriter that must not throw reports instead. | Archive failure returns a refusal; `writeFileAtomicSync` unlinks its temp on a throw; the repair (a failed read or backup copy included) and the relink return an error | fault runs (no `false-ok`, no `false-fail`, no loss, no `threw`) |
| TR9 | A retry after any crash converges: one block, the range archived once. | Archive dedupe; `resolveBlockRange` finds a done range | depth2 |
| TR10 | Nothing is left behind once recovery has run. | Temp cleanup; `sweepStaleStagingFiles` at the next compact (1 h); `sweepStaleTempFiles` at store start; verify dirs swept by marker, or when their exact name holds nothing; locks released or taken over when stale | every run (`orphan-*`, `tmp-left`; N1 is the exception) |
| TR11 | Rotation puts each transcript record in exactly one file, its month's. | Archives appended durably before the rename, dedupe by the archive's last record; splice before and after the rename; an unfinished last line skips or abandons the pass; lock and inode checks | rotation runs (Q1 is the exception) |
| TR12 | Forced compaction stops: a rewrite that keeps failing is not retried in a loop. | A refused rewrite ends the rounds (`stopped`) | force: one summary call, three archive attempts, then stop |

## Write points

The compact's dry run (a daily rollup of day 1, 45 points, 21 writes), and what a kill just before or after each one leaves. Every row was run.

| Points | Writes | A kill there leaves |
|---|---|---|
| 9–13 | The chain check's sibling project dir: `mkdir`, the marker, the staged file, `rm` | The session untouched. Killed between `mkdir` and the marker: an empty dir the next compact's sweep removes |
| 18–30 | The archive append: lock dir prepared and renamed in, the dedupe read, `open`, `write`, `fsync`, dir `fsync`, lock removed | The session untouched; the range in the archive, or part of it after a torn write: the retry archives what is missing (dedupe by uuid), and its append starts with a newline, so the fragment stays one bad line. The retry archives nothing twice (dedupe) and the lock, its owner dead, is taken over |
| 32–35 | The staging file: `open`, `write`, `fsync`, `chmod` | The session untouched; a `<id>.jsonl.<pid>.<uuid>.tmp` the next compact sweeps after an hour |
| 38 | `rename:session` | Before: as above. After: the compacted file, no trigger (F2) |
| 40 | Dir `fsync` | The compacted file, no trigger (F2) |
| 41–43 | The drain: `fstat`, `read`, 5 ms waits | The compacted file, no trigger (F2); a write that reached the old inode and was not yet drained is lost (Q1). A failed read here ends the drain; the run still reports success, with `drainIncomplete`, and writes the trigger. A torn append here: F8 |
| 44 | `appendFile:trigger` | Before: no trigger (F2). After: done |

The prune (33 points, 17 writes) has the same shape without the chain check: the archive append of the records it stubs, as they were (6–18: lock, dedupe read, `open`, `write`, `fsync`, dir `fsync`, lock removed; over an archive that exists the dedupe read adds `open`, `fstat`, `read`, for 37 points), staging (20–23), `rename` (26), dir `fsync` (28), drain, trigger (32). A kill before the rename leaves the session untouched and the originals archived; the retry stubs the same records and its dedupe archives none again. The relink and the cap (6 writes each) stage, rename, dir `fsync` and drain, with no archive and no trigger. The repair (18 points, 7 writes) reads to the last complete line, splices late appends, copies the file to `<id>.jsonl.repair.bak`, stages, renames and drains. Forced compaction (87 writes) is a prune, two chain-checked compacts and a cap, then removes the trigger. Its first compact archives the range's records the prune did not stub; the stubbed ones it finds archived by uuid, as they were. Rotation (34 points, 15 writes) takes the rotation lock, appends each earlier month to its archive durably, writes the temp, splices appends, checks lock and inode, `fsync`s and renames, drains, and releases the lock.

## Findings

Ranked by severity times likelihood for one owner on one Mac. An open finding is pinned in a test (`pinnedRewrite("F…")`); when a fix makes that test fail, update this section and flip the pin. Likelihoods are estimates, not measurements.

| Rank | Finding | Severity | Likelihood | Fix size |
|---|---|---|---|---|
| 1 | F8: a drain append torn by a full disk leaves the new file ending in a half line | Medium | Very low | M |
| 2 | F2: an out-of-process `tomo lcm` killed after its rename leaves no reload trigger | Low | Very low | M |

### F8: a drain append torn by a full disk leaves the new file ending in a half line

- **Sequence**: after the rename, `drainOldInodeAfterRename` carries lines that reached the old inode with one `appendFileSync` to the path. If that write fails part way (ENOSPC, EIO), the bytes written stay: the new file ends in part of a line. The rewrite reports `drainIncomplete` and logs an error, and goes on to write its trigger. The live CLI's next append (`line + "\n"` by path) lands on that half line: the two become one line no reader parses.
- **Owner sees**: nothing at once; the live session holds its context in memory. On the next resume the SDK's loader skips the glued line, so both the half-carried record and the CLI's next record are gone from what the model sees, and the records after them hang from a parent the loader cannot find. No rewriter mends it: each carries the line byte for byte (TR2).
- **Exact conditions**: all of: a write through an fd opened before the rename reaches the old inode after the last splice read, so the drain has something to carry (the Q1 window, about 10 ms); the disk fills, or the device fails, in the milliseconds between the staging write (a full copy of the file, which succeeded) and that append of a line or two; the write lands part of its bytes. Every rewriter that calls the drain: compact, prune, relink, cap, repair. Rotation has its own drain and abandons on a half line (F5).
- **Why it stays open**: no small fix is safe. Truncating back to the size before the append can cut a line the live CLI appended by path meanwhile; appending a newline after the failure is another write on a full disk, and a write retried in a loop is forbidden. A fix would hold the drained lines back and have the next rewrite or the resume's repair end a half last line before anything else.
- **Tests**: findings `F8` (an ENOSPC torn at the drain's `appendFile:session`: the run is `ok`, the session ends without its newline, `torn-session`).

### F2: an out-of-process `tomo lcm` killed after its rename leaves no reload trigger

- **Sequence**: the trigger is appended after the rename, the dir `fsync` and the drain. A `tomo lcm` process (a rollup, `compact` or `prune` from the CLI) killed after `rename:session` and before `appendFile:trigger` leaves the new file and no trigger. The retry cannot help: the range is already compacted, so it does nothing and writes no trigger. The same holds for a failed trigger append in that process: it warns, and the daemon is not told.
- **What is covered**: inside the daemon (`lcm_rollup`, `lcm_prune`, whose MCP server is `createSdkMcpServer`), a failed trigger append is reported (`triggerMissing` on the compact's and the prune's result); the tool passes it to `finishCompact`, and the manager treats the session as if its trigger were on disk (`untriggeredReloads`): the reservation is held, and the session reloads before its next turn (`reloadDueBeforeTurn`) or at the end of this one (`recordTurnCompletion`). A kill inside the daemon kills the live session too, and the restart resumes the file. Tests: `live-session-manager.test.ts` ("could not write its trigger", "without its trigger"), `lcm-mcp-tools.test.ts` ("trigger cannot be written"), `compact.test.ts`.
- **Owner sees**: after a killed `tomo lcm`, the live session goes on with its pre-compact context; nothing says so. Its reservation stays in `rewriting` for 30 minutes (`COMPACT_RESERVATION_REWRITE_SAFETY_MS`, `compact-reservations.ts`): meanwhile background launches are denied and rollups return `already-pending`. Then it is released, since no trigger is on disk. The compaction takes effect at the next idle close or restart (the resume reads the file; its CLI's appends parented on removed records are re-linked), at the next compaction that writes a trigger, or at forced compaction (`lcm.forceCompactAtPct`, 95 by default).
- **Exact conditions**: a `tomo lcm` process killed in the window between the rename and the trigger (a dir `fsync` and at least two drain passes 5 ms apart, so about 10 ms), for example when the owner stops a Bash call that runs it; or its 30-byte trigger append failing after the staging write succeeded.
- **Why it stays open**: the daemon has no signal for it. "Rewritten from elsewhere" is detected only through the trigger file (`reloadDueBeforeTurn`, the reservations' `reloadPending`); nothing compares the file's inode with the one the live session loaded. The reservation records no owner: the CLI's `reserveCompact` over the watch socket sends only the SDK id, and a dropped connection deliberately means nothing (`compact-reservations.ts`), so a dead rewriter cannot be told from a slow one before the 30-minute timeout. Closing it needs a design choice: the CLI's pid in the reservation (a socket protocol change) and a liveness check in `current()`, plus a signal that the file was replaced (the inode at `reserve` against the inode at settle) that makes the settle hold for a reload with no trigger. Writing the trigger before the rename is not safe: a turn starting in the gap consumes the trigger and resumes the old file, so the compaction is missed the same way; and a rename then refused (another rewrite published, the chain check failed) leaves a trigger whose consumption marks a compaction that did not happen (`onCompacted`, `noteCompacted` in `context-nudger.ts`).
- **Tests**: findings `F2`; crash runs (`no-trigger` at `rename`, `fsync:dir`, `appendFile:trigger`); depth2; rebuild.

### Fixed

Each with the invariant that holds and the test that holds it.

- **F1, Q3: the repair before resume.** It reads a snapshot to the last complete line through the fd it renames over, carries unparseable lines byte for byte (`parseJsonl(…, { preserveUnparseable: true })`), splices lines appended meanwhile with `readLateAppends` (a line still in flight refuses), and drains the old inode after the rename, as the cap does (`src/sessions/repair.ts`). A last line that is one whole JSON object without its newline is complete, at the snapshot and at the late read (`unterminatedRecordAt`): no proper prefix of an object parses, so a writer part way through its single `line + "\n"` write lacks at most the newline, and a newline that lands on the old inode after the rename drains as a blank line. A last line that does not parse, or parses as anything but an object (a number may still be growing), refuses. The other rewriters still refuse any unterminated last line. TR1, TR2. Tests: findings `F1, Q3 (fixed)`; interleave-others, repair (`append`, `held`, `partial`: only Q1 remains); the repair scenario's fixture has the unparseable lines; `sdk-session-repair.test.ts`.
- **F3: nothing after a rewrite's rename throws.** `writeFileAtomicSync` sets the mode on the temp before the rename, so a throw always means `path` is untouched; `drainOldInodeAfterRename` ends on a failed read or append with an error logged and `drainIncomplete` set, which the compact, the prune and the repair put on their results and `lcm_rollup`, `lcm_prune` and `tomo lcm` show (`drainIncompleteReport`). A published rewrite is reported as published and writes its trigger. TR7, TR8. Tests: findings `F3 (fixed)`; crash runs (no `false-fail` anywhere; a read fault in the drain is `{}`); `compact.test.ts`, `lcm-mcp-tools.test.ts` ("drain failed").
- **F4: the archive dedupe read is under the archive lock** with its append (`archiveEvents`), so two ungated compacts of one range archive it once. TR3. Tests: findings `F4 (fixed)`; interleave and rebuild, against a second compact at every point.
- **F5: rotation never renames over an unfinished last line.** A half line at its first read skips the pass, nothing written; one that arrives before its splice abandons it before the rename (`readCompleteLinesFromFd`'s `partial`). The store's next append ends a dead writer's half line (`appendLinesSync`), and a later pass rotates; the harness's rotation recovery models that next message. TR11, `lost-partial`. Tests: findings `F5 (fixed)`; interleave-others, rotation `partial` (begun at or before the splice's read: nothing; after it: Q1).
- **F6: an empty verify dir is swept.** `sweepStaleVerifyDirs` removes, with `rmdir`, a dir of the exact `<project dir>-lcm-verify-<32 hex>` name that holds nothing once it is an hour old; one holding anything but no marker is left alone. TR10. Tests: findings `F6 (fixed)`; crash, depth2, force and rebuild runs (no `orphan-verify`).
- **F7: the repair before resume never throws.** A failed read or backup copy is a refusal reported through `result.error` (the file untouched; `prepareResume` logs it and the resume goes ahead), never a throw out of `createLiveSession`. TR8. Tests: findings `F7 (fixed)`; crash, repair (no `threw` for any read or write fault).

### Notes

- **N1**: a prune, relink, cap or repair killed while staging leaves its temp file until a compact in that directory sweeps it (after an hour). Depth2 shows it when the retry dies after the recovery's sweep. Harmless.
- Orphaned `.lock.<pid>.<token>` prepared dirs of a lock killed mid-acquire are never swept. Harmless.
- **N3**: the archive dedupe read (`archivedUuidsInTail`) is best effort: a read that fails skips nothing, so what the tail already held is archived again (`archived-twice:`), a duplicate and never a loss. It shows where a run fails a read of an archive that exists: forced compaction's compact after its prune, and the prune over an archive (EIO at each read point). The root rule ("unreadable is not empty") would have the append refuse instead; that would change the compact's behaviour too, so it is left as is and pinned.

## Questions and trade-offs

- **Q1: the drain's residual window.** A write through an fd opened before the rename that lands after the drain's last read (two quiet passes, about 10 ms), or a line whose first half precedes the last splice read and whose rest comes after the drain, is lost. Every rewriter documents this (rotation: "a microsecond window only a shared lock would close"). The SDK appends one line per `appendFile` call (open, write, close), so the window needs a writer descheduled between its `open` and `write` for longer than the drain. Recommended: keep it; a shared lock with the SDK is not available. Pinned (`Q1`) so a change shows.
- **Q2 (fixed): a prune keeps a copy of what it stubs.** Every prune that rewrites archives the records it stubs, each as it was before its first stub (`BlockPruner.originals`), to the session's archive (`compactionArchivePath`): `lcm_prune`, `tomo lcm prune-tools` (with or without `--channel-key`, which is not used) and forced compaction all pass it; a dry run archives nothing. Only those records, not the file: a whole-file copy would grow the archive by the session at each prune and fill the dedupe's 4 MiB tail window. They go through `archiveEvents` (`compact.ts`), as `_archived` lines (`_archivedAt`, `_originalIdx`), under the archive lock from the dedupe read to the append, `durable`, before the rename: a kill never leaves a stub whose original is nowhere. Deduped by uuid, so a retry, or a prune after one, archives no record twice; a record without a uuid is archived again by a retry (no prune stubs such a record in the fixture, and a duplicate is not a loss). An archive that cannot be written refuses the prune, the session untouched, with the reason in its result. The archive grows by the stubbed records only, about the characters the prune removed (each stubbed tool result or image whole, with its record's other fields). The first prune of a long session can still archive several MB of originals, and the compact that follows (forced compaction) reads only the archive's last 4 MiB / 5000 lines for its dedupe: it may then archive the stubbed copies of earlier originals again, duplicates beside the originals, never a loss. TR1. Tests: findings `Q2 (fixed)`; crash, interleave and depth2 runs (`pruned-unkept:` now reads the archive); `prune-tools.test.ts`, `lcm-mcp-tools.test.ts`, `cli-read-commands.test.ts`.
- **Q4: between `refuseIfReplaced` and `renameSync`.** A rename by another process in that gap is overwritten. In the second-rewriter runs this never loses a record (the other rewrite's removals are archived, its additions recomputable), and the daemon's reservations keep rewriters apart. Recommended: accept; closing it needs a compare-and-rename Node does not offer.
- **Q5: compact counts what a prune archived as its archive.** Forced compaction prunes first; its compact then finds the stubbed records' originals in the archive (by uuid) and skips them, so the archive's copy of each is the original, not its stub, and archives the rest of the range itself. An older archive's pre-prune whole-file snapshot lines (unmarked) count the same way by uuid. Stated in `archiveEvents`'s header. Recommended: keep.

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
| atomic write: `chmod` on the file after the rename | killed | — |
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

The new tests kill 36 of 48 on a violation; the existing ones kill 36 (counted when the findings were written; the mutants of the fixes are in the next table). Why the new tests miss the last twelve:

- **Equivalent in a model without time or power loss**: the `fsync`s, the drain's second quiet pass, and rotation's splice before the rename (its drain after the rename reads from the same cursor and carries those lines over).
- **Exclusion the harness assumes**: the archive lock and rotation's lock (a second actor runs whole, never inside another's critical section; fidelity 2), and the sweep's age test (no staging file is in flight while a sweep runs).
- **Covered twice**: the inode check after the gate (the one at the rename refuses the same case; the archive append in between is deduped). TR6 is checked only through its effects, a lost or duplicated record; a mutant that undoes another rewrite without losing a record (relink's and repair's inode checks) goes unseen. The repair's backup copy is a file no check reads.
- **Never exercised**: the chain check refusing. Every rewrite here produces a valid chain; `tests/lcm-chain-contract.test.ts` holds that check.

Mutants of the fixes, each applied alone to a scratch copy and run against the harness's tests and the fix's own:

| Mutant | Killed by |
|---|---|
| repair: no late splice; no drain; drops unparseable lines; a throw out of it | findings, interleave-others, crash |
| repair: late appends spliced unrepaired; a whole unterminated last line refused at the snapshot, at the late read | findings, `sdk-session-repair.test.ts` |
| drain: a failed read or append throws past the publish | findings, crash |
| a failed drain not reported: `drainIncomplete` dropped by the compact, the prune, the tools | `compact.test.ts`, `lcm-mcp-tools.test.ts` |
| archive dedupe read outside the archive lock | findings, interleave, rebuild |
| verify sweep: skips an empty unmarked dir; removes an unmarked dir that holds something; ignores the empty dir's age | findings, crash |
| rotation: no skip on a half line at its first read; no abandon on one at its splice | findings, interleave-others |
| the tool path does not report `triggerMissing`; the manager ignores it | `lcm-mcp-tools.test.ts`, `live-session-manager.test.ts` |
| prune (Q2): archives nothing; archives the stubs, not the originals; archives after its rename; publishes after a failed archive | findings, crash, `prune-tools.test.ts` |
| prune (Q2): `lcm_prune` passes no archive; `tomo lcm prune-tools` passes none | `lcm-mcp-tools.test.ts`; `cli-read-commands.test.ts` |

## Gaps not covered

In order of value:

1. Power loss: what is on disk when the machine stops, as against a kill, which keeps every completed write (fidelity 1). The most valuable remaining gap: the `fsync`s and the archive-before-rename order are held only by `tests/durable-rewrites.test.ts`'s call order.
2. The archive dedupe window (4 MiB, 5000 lines) and multi-chunk reads and writes.
3. The daemon side of the trigger: `reloadDueBeforeTurn`, reservations, `finish`. Unit tests hold the in-daemon reload without a trigger; nothing runs a rewriter process killed against a live daemon (F2).
4. `fs/promises` paths.
5. Two live daemons: the pid file prevents it.
6. `prepareResume` reads `sessions.get(key).messages` before the repair, outside its catch. It throws only on a cache miss for a transcript that opens but cannot be read (EIO, or a directory at its path: `readSync` in `iterateJsonlBackwardsSync`); one that will not open (EACCES) reads as empty, and the repair then fills empty blocks with the placeholder instead of the transcript's text. A throw rejects `createLiveSession` and fails that turn, not the daemon; a turn for an inbound message has usually read the same session first (`inbound-transcript.ts`), so it fails there. Not a rewrite hazard; left as is.

Judged not worth a harness:

- `/rewind`: it rewrites no JSONL file of Tomo's; the SDK's `forkSession` writes a new one and `deleteSession` removes one.
- `/new`: a registry change; no session file is rewritten.
- The image strip: it rewrites an archive, not a live session, under the same archive lock the compact takes, so its only race is the lock's own exclusion, which the harness assumes.
