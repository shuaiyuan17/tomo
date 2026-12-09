# src/sessions

The session registry (`_sessions.json`), transcripts, pending notes (rows in `tomo.db`), summons, key helpers, recall scoring.

## Owner resolution

`config.owner` comes from the `owner` block or, in older files, from `identities` (read forever): one identity → the owner; several → `web.ownerIdentity`, else the first, with a startup warning; none → the single DM allowlist entry if there is exactly one, else no owner and every DM is ignored. Other identities' sessions, transcripts and cron jobs are never touched. `replyPolicy` is ignored: replies go to the channel the owner last wrote from.

`Agent.prepareOwner()` adopts a single legacy per-channel owner session only while the owner key has no SDK session, and `migrateSessionKey` folds a metadata-only stub under the destination instead of making a second active entry. So the owner session cannot fork. `tomo init` also pre-creates the owner's entry.

## Registry

- Every mutator goes through `mutateRegistry(op, mode, fn)`: the cross-process lock is held for the whole load → mutate → save, with a fresh read inside it. The daemon and a short CLI write the same file; publishing a snapshot read before the other's write is a lost update no atomic rename prevents (#356).
- **A registry that cannot be read is not an empty one.** ENOENT is empty; any other failure keeps the last good state in memory and refuses to save until a load succeeds.
- How it refuses depends on the mutator, and the same split holds for a lock that cannot be taken. Bookkeeping (`updateStats`, `touchSession`, `setChatTitle`, `addParticipant`, `setReplyTarget`) skips: it runs on the message path, where a throw drops a message or fails a good turn. Link changes (`setSdkSessionId`, `clearSdkSessionId`, `retireSdkSessionId`, `migrateSessionKey`) throw `SessionRegistryReadError`. Both check BEFORE mutating.
- The per-message mutators return without the lock when nothing would change. That relies on the stat cache (device + inode, size, ns mtime/ctime), which is recorded only for a file read or written under the lock. A link change whose save threw re-reads the file, so this path never answers from an unsaved change.
- Every registry write is fsynced. Every saved link change also rewrites `_sessions.json.bak` (a failed backup is retried after the next save; each start repairs a missing or outdated one). A backup without a `sessions` array is never used.
- **Recovery from `.bak`** happens only in a process that holds no entries yet and finds a 0-byte or unparseable file. The bad file gets a second name (`.corrupt-<ts>`), never a rename: the primary path must exist throughout, because a missing registry reads as empty. With no usable `.bak`, a 0-byte file in a directory with history is refused. A process that already holds entries, a read-only reader (the web process) and an I/O read error never recover.
- **Any new path that removes a registry entry records its legacy stem in `_legacy_stems.json` first**, and refuses to forget when that write fails (as `cleanupExpired`, `clearSdkSessionId` and `migrateSessionKey` do). Otherwise a shared legacy file becomes adoptable by the wrong key.

## Transcript filenames

`transcriptFileStem(key)`: `<stem>.jsonl` active, `_archive_<stem>_<YYYY-MM>.jsonl` rotated. Two keys never share a file, also on a case-insensitive disk. A key drawn only from `[a-z0-9:-]` keeps its legacy stem; anything else gets `<legacy stem>.<12 hex of sha256(key)>` (`.` is outside the legacy safe set, so the families never meet). `dm:alex` and `telegram:-100123` keep their names; `dm:two words` does not. Never build a path by hand (#357).

Files under the old names move lazily, on the first touch of a key (`ensureTranscriptMigrated`, under `_transcripts.lock`; its header has the full reasoning). It never throws on the message path, and it only renames, never rewrites. These look like details and are not:

- **Ownership is compared case-folded and read from the ledger, the registry and the session cache**, never inferred. If another known key maps to the same legacy stem, the file is ambiguous: nothing is merged or guessed. An unreadable source means `unknown`: deferred, nothing adopted.
- **A key that keeps its legacy stem is checked too.** `dm:a:b` keeps `dm_a_b.jsonl`, which `dm:a_b` once shared. It cannot leave the file in place, so the family is parked as `<stem>.ambiguous-<ts>.jsonl`. That name is also the record that the decision was taken: without it every restart would park the fresh history again.
- **A key is marked migrated only once the migration finished.** A failed attempt is retried, throttled by `TRANSCRIPT_MIGRATION_RETRY_MS`, and shown by `store.migrationStatus()` (`settled` and `deferred` mean something only once keys have been touched). Marking first once left a whole history on disk and unreachable. Until a `shared` family is parked, `get()` serves an EMPTY session and search finds nothing: the file holds another session's history too. `append` still writes there, and those records are parked with the family.
- **Moves are `link` then `unlink`, never check-then-rename** (`moveWithoutClobber`): another process's `append()` fits into that window and is overwritten. EEXIST → sidecar; same inode → our own interrupted move. Only a filesystem without hard links falls back.
- **Sidecars (`….legacy-<ts>.jsonl`) are read, never written**: the legacy file when the destination name was taken. Readers go through `transcriptReadSet`; writers (`append`, `getLastSeq`, rotation) stay on `transcriptPath` + `archivesForStem`. `seq` is unique only within the active file and its rotations, and `seq` bounds ignore sidecar records.
- **A sidecar is not necessarily older than the file beside it.** Never take time order from filenames: with a sidecar present, search has no cross-file early exit and sorts by timestamp, `loadTranscript` sorts the merged tail, `transcriptCreatedAt` takes the minimum. Without one the ordered fast paths run; keep it so, every message pays for them.
- **Quarantine and ledger repair are never assumed done.** A parked family is rescanned on every attempt, and files whose newest record predates the marker are still parked. One unreadable row in `_legacy_stems.json` defers only that stem: the row is copied verbatim to a `.corrupt-<ts>` sibling, the good rows stay, and nothing is rebuilt from `{}`.
