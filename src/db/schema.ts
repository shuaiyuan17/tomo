import type { TomoDb } from "./index.js";

/** One forward-only schema step; runs inside its own transaction. */
export interface Migration {
  version: number;
  up(db: TomoDb): void;
}

/**
 * Tomo's schema, oldest first. Append only: a step that has shipped is never
 * edited, because a database that already ran it will not run it again
 * (tests/db-migrations-frozen.test.ts holds a digest of each).
 */
export const TOMO_DB_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    up(db) {
      db.exec(`
        CREATE TABLE meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        ) STRICT;

        -- Prompt notes waiting for a session's next turn (src/agent/pending-notes-queue.ts),
        -- one row per note, in queue order. Was sessions/_pending_notes.json.
        CREATE TABLE pending_notes (
          session_key TEXT NOT NULL,
          position INTEGER NOT NULL,
          note TEXT NOT NULL,
          PRIMARY KEY (session_key, position)
        ) STRICT;
      `);
    },
  },
  {
    version: 2,
    up(db) {
      db.exec(`
        -- Scheduled tasks (src/cron/store.ts), one row per job, in creation order
        -- (seq). The record is the JSON the old data/cron/jobs.json held; the
        -- columns after it are read-only mirrors for tomo db dump and sqlite3.
        CREATE TABLE cron_jobs (
          seq INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          job TEXT NOT NULL CHECK (json_valid(job) AND json_extract(job, '$.id') = id),
          name ANY GENERATED ALWAYS AS (json_extract(job, '$.name')) VIRTUAL,
          session_key ANY GENERATED ALWAYS AS (json_extract(job, '$.sessionKey')) VIRTUAL,
          enabled ANY GENERATED ALWAYS AS (json_extract(job, '$.enabled')) VIRTUAL,
          next_run_at ANY GENERATED ALWAYS AS (json_extract(job, '$.nextRunAt')) VIRTUAL,
          last_status ANY GENERATED ALWAYS AS (json_extract(job, '$.lastStatus')) VIRTUAL
        ) STRICT;
      `);
    },
  },
  {
    version: 3,
    up(db) {
      db.exec(`
        -- Sub-session tasks (src/agent/subsessions/store.ts), one row per task,
        -- in creation order (seq). The record is the JSON one task had in the
        -- old data/subsessions.json; the columns after it are read-only
        -- mirrors for tomo db dump and sqlite3.
        CREATE TABLE subsessions (
          seq INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          record TEXT NOT NULL CHECK (json_valid(record) AND json_extract(record, '$.id') = id),
          session_key ANY GENERATED ALWAYS AS (json_extract(record, '$.sessionKey')) VIRTUAL,
          parent_key ANY GENERATED ALWAYS AS (json_extract(record, '$.parentKey')) VIRTUAL,
          title ANY GENERATED ALWAYS AS (json_extract(record, '$.title')) VIRTUAL,
          status ANY GENERATED ALWAYS AS (json_extract(record, '$.status')) VIRTUAL
        ) STRICT;

        -- The table-wide fields of the old file: one row, present once the
        -- table was written (or imported) at least once. No row: a table never
        -- written, which the service tells apart from an empty one ("missing").
        CREATE TABLE subsessions_state (
          one INTEGER PRIMARY KEY CHECK (one = 1),
          next_id INTEGER NOT NULL CHECK (next_id >= 1),
          untrusted TEXT CHECK (untrusted IS NULL OR json_valid(untrusted))
        ) STRICT;
      `);
    },
  },
  {
    version: 4,
    up(db) {
      db.exec(`
        -- The durable inbox (src/agent/durable-inbox.ts): one row per inbound
        -- message, from "accepted" until well after it was consumed. Was
        -- data/inbox.jsonl. Status moves forward only: received -> started ->
        -- done. A done row keeps only its id (a dedup tombstone) and is pruned
        -- after the retention window. record is the message as accepted (JSON,
        -- attachment bytes never included); the columns after it are
        -- read-only mirrors for tomo db dump and sqlite3.
        CREATE TABLE inbox (
          seq INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL CHECK (status IN ('received', 'started', 'done')),
          received_at INTEGER NOT NULL,
          started_at INTEGER,
          done_at INTEGER,
          self_restart TEXT CHECK (self_restart IS NULL OR json_valid(self_restart)),
          record TEXT CHECK (record IS NULL OR (json_valid(record) AND json_extract(record, '$.id') = id)),
          channel ANY GENERATED ALWAYS AS (json_extract(record, '$.channel')) VIRTUAL,
          session_key ANY GENERATED ALWAYS AS (json_extract(record, '$.resolution.sessionKey')) VIRTUAL,
          CHECK ((status = 'done') = (done_at IS NOT NULL)),
          CHECK (status = 'done' OR record IS NOT NULL)
        ) STRICT;
        CREATE INDEX inbox_live ON inbox (received_at, seq) WHERE status != 'done';
        CREATE INDEX inbox_done ON inbox (done_at) WHERE status = 'done';
      `);
    },
  },
  {
    version: 5,
    up(db) {
      db.exec(`
        -- The memory write ledger (src/memory/ledger.ts): one row per write the
        -- memory tools made. An audit record beside the Markdown files, never
        -- the truth: memory works without it. Holds private memory text
        -- (removed / added), so nothing under src/web reads it and it enters no
        -- prompt. removed / added are the write's line diff, each at most 16 KB
        -- (truncated = 1 when either was cut), '' for none, and NULL once the
        -- text is dropped (MEMORY_LEDGER_TEXT_DAYS); the rest stays.
        -- origin: turn | pass:<YYYY-MM-DD> | upkeep:<YYYY-Www> | group:<key> |
        -- task:<id> (later: outside). verified: unverified | verified |
        -- not-checked (journal/ paths). Neither has a CHECK, so the later
        -- stages can add values without rebuilding the table.
        CREATE TABLE memory_writes (
          id INTEGER PRIMARY KEY,
          at INTEGER NOT NULL,
          origin TEXT NOT NULL,
          tool TEXT NOT NULL,
          path TEXT NOT NULL,
          to_path TEXT,
          before_version TEXT,
          after_version TEXT,
          removed TEXT,
          added TEXT,
          truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1)),
          kept TEXT,
          verified TEXT NOT NULL DEFAULT 'unverified'
        ) STRICT;
        CREATE INDEX memory_writes_at ON memory_writes (at);
        CREATE INDEX memory_writes_origin ON memory_writes (origin, at);
        CREATE INDEX memory_writes_unverified ON memory_writes (at) WHERE verified = 'unverified';

        -- The memory jobs' runs (src/memory/runs.ts): one row per attempt at
        -- the daily memory pass (job 'pass', period YYYY-MM-DD) and the weekly
        -- upkeep ('upkeep', YYYY-Www); 'verify' comes later. outcome: running |
        -- done | ran (the rollup did not land) | skipped | failed, with a
        -- reason for the last three. done means the turn that carried the
        -- step completed and its rollup landed, not that the step was done in
        -- full (the model may cut it short; the harness cannot see that):
        -- writes is the evidence. writes: counted from memory_writes by the
        -- run's origin when it ends.
        -- checked / found: the verify job's (NULL for the others).
        CREATE TABLE memory_runs (
          id INTEGER PRIMARY KEY,
          job TEXT NOT NULL,
          period TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          outcome TEXT NOT NULL,
          reason TEXT,
          writes INTEGER,
          checked INTEGER,
          found INTEGER
        ) STRICT;
        CREATE INDEX memory_runs_period ON memory_runs (job, period, started_at);
      `);
    },
  },
  {
    version: 6,
    up(db) {
      db.exec(`
        -- What the nightly memory check found (src/memory/checks.ts): one row
        -- per lens that failed or held on a change, appended by the check run
        -- (run_id: its memory_runs row). Holds private memory text (lines,
        -- reason, evidence), so like the ledger nothing under src/web reads
        -- it and it enters no prompt; the text is dropped after the ledger's
        -- retention (reason / evidence / lines NULL), the rest stays.
        -- write_ids: JSON array of the memory_writes ids it concerns;
        -- first_write_at: the oldest of those writes' time (its text goes
        -- when that write's ledger text goes). lens: evidence | temporal | preservation | placement.
        -- verdict: fail | hold. status: open | fixed | dismissed |
        -- waiting-owner (only open is written so far); times_listed: how often
        -- it was put to the owner's DM (stage 3). No CHECK on the text
        -- columns, so later stages can add values without rebuilding.
        CREATE TABLE memory_checks (
          id INTEGER PRIMARY KEY,
          created_at INTEGER NOT NULL,
          run_id INTEGER,
          write_ids TEXT NOT NULL,
          first_write_at INTEGER NOT NULL,
          path TEXT NOT NULL,
          lines TEXT,
          lens TEXT NOT NULL,
          verdict TEXT NOT NULL,
          reason TEXT,
          evidence TEXT,
          status TEXT NOT NULL DEFAULT 'open',
          times_listed INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE INDEX memory_checks_status ON memory_checks (status, created_at);
        CREATE INDEX memory_checks_created ON memory_checks (created_at);
        CREATE INDEX memory_checks_first_write ON memory_checks (first_write_at) WHERE reason IS NOT NULL;
        -- How many check sessions a write was offered to: one offered twice
        -- and still without every verdict is given up on (not-checked), so
        -- the same change is never offered a third time.
        ALTER TABLE memory_writes ADD COLUMN verify_attempts INTEGER NOT NULL DEFAULT 0;
        -- The nightly check's liveness: a verify run touches heartbeat_at at
        -- the start and end of each session; a running row whose heartbeat
        -- is older than a session's limit plus a margin was cut off. Other
        -- jobs leave it NULL.
        ALTER TABLE memory_runs ADD COLUMN heartbeat_at INTEGER;
      `);
    },
  },
  {
    version: 7,
    up(db) {
      db.exec(`
        -- How a finding was handled (stage 3 of the memory loop,
        -- src/memory/checks.ts): status becomes fixed | dismissed |
        -- waiting-owner, or parked once memory_check_list has shown it on
        -- three days and it is still open. resolved_at: when
        -- memory_check_resolve took it; resolution: the note it was given
        -- (private text like the rest: dropped with lines, reason and
        -- evidence). last_listed_day: the local day (YYYY-MM-DD)
        -- memory_check_list last showed it, so times_listed counts days.
        -- notified_at: when the urgent note covering it was queued (or one
        -- was found already pending); NULL means no note yet.
        ALTER TABLE memory_checks ADD COLUMN resolved_at INTEGER;
        ALTER TABLE memory_checks ADD COLUMN resolution TEXT;
        ALTER TABLE memory_checks ADD COLUMN last_listed_day TEXT;
        ALTER TABLE memory_checks ADD COLUMN notified_at INTEGER;
      `);
    },
  },
  {
    version: 8,
    up(db) {
      db.exec(`
        -- The memory loop's gaps (§7 of its design). Like the other memory
        -- tables these hold private memory paths (and, in memory_checks,
        -- text): nothing under src/web reads them, none enters a prompt.
        --
        -- kind: 'change' (a finding on recorded changes, write_ids naming
        -- them) or 'recheck' (the rotating re-check of a file's existing
        -- content, src/memory/recheck.ts: write_ids '[]', first_write_at the
        -- time the file was read, so its text is dropped 30 days after).
        ALTER TABLE memory_checks ADD COLUMN kind TEXT NOT NULL DEFAULT 'change';
        -- correction = 1: the check's evidence lens passed this write and
        -- saw it as the owner correcting a value memory held.
        -- corrects_write: the earlier write that added the corrected lines
        -- (NULL: none found in the ledger).
        ALTER TABLE memory_writes ADD COLUMN correction INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE memory_writes ADD COLUMN corrects_write INTEGER;
        CREATE INDEX memory_writes_correction ON memory_writes (at) WHERE correction = 1;
        -- rechecked: the verify job's files re-checked (NULL for the others).
        ALTER TABLE memory_runs ADD COLUMN rechecked INTEGER;
        -- The rotating re-check, one row per memory file it offered:
        -- version / checked_at: the version it last judged and when (NULL:
        -- never judged); offered_at: when it was last offered (the rotation
        -- goes oldest offered first).
        CREATE TABLE memory_rechecks (
          path TEXT PRIMARY KEY,
          version TEXT,
          checked_at INTEGER,
          offered_at INTEGER NOT NULL
        ) STRICT;
        -- Edits made outside the memory tools (src/memory/outside.ts): every
        -- memory file's version as the last complete nightly scan saw it
        -- (key: the folded path). memory_outside_scan (one row): at /
        -- ledger_id, when the last complete scan ran and the highest
        -- memory_writes id it accounted for (NULL: no baseline yet, the
        -- first complete scan takes one silently); tried_at / partial, the
        -- last attempt and whether it was incomplete; seq, bumped by each
        -- complete scan's commit (a scan that started from an older seq
        -- does not commit). memory_file_versions.version '' means present
        -- but never readable.
        CREATE TABLE memory_file_versions (
          key TEXT PRIMARY KEY,
          path TEXT NOT NULL,
          version TEXT NOT NULL
        ) STRICT;
        CREATE TABLE memory_outside_scan (
          one INTEGER PRIMARY KEY CHECK (one = 1),
          at INTEGER,
          ledger_id INTEGER,
          tried_at INTEGER NOT NULL,
          partial INTEGER NOT NULL DEFAULT 0,
          seq INTEGER NOT NULL DEFAULT 0
        ) STRICT;
      `);
    },
  },
  {
    version: 9,
    up(db) {
      db.exec(`
        -- Indexes for the memory loop's reads, which otherwise scan tables
        -- that only grow (memory_writes and memory_checks keep their rows;
        -- only the text goes).
        --
        -- Correction attribution (attributeCorrection) and fixMissing look up
        -- one file's earlier writes, following moves back by their
        -- destination.
        CREATE INDEX memory_writes_path ON memory_writes (path);
        CREATE INDEX memory_writes_to_path ON memory_writes (to_path) WHERE to_path IS NOT NULL;
        -- correctionSummary's re-check findings on one file.
        CREATE INDEX memory_checks_recheck ON memory_checks (path, created_at) WHERE kind = 'recheck';
        -- memory_checks_first_write (WHERE reason IS NOT NULL) was never
        -- usable by pruneMemoryCheckText, whose predicate is the OR of the
        -- four text columns: a partial index serves a query only when the
        -- query implies the index's WHERE. This one's WHERE is that same OR,
        -- written exactly as the prune writes it, so the daily prune reads
        -- only the rows that still hold text.
        DROP INDEX IF EXISTS memory_checks_first_write;
        CREATE INDEX memory_checks_text ON memory_checks (first_write_at)
          WHERE lines IS NOT NULL OR reason IS NOT NULL OR evidence IS NOT NULL OR resolution IS NOT NULL;
      `);
    },
  },
  {
    version: 10,
    up(db) {
      db.exec(`
        -- A group's background turns (a delegate, a restart notice) queued or
        -- waiting for the owner's session to be reloadable without their
        -- private context (src/agent/deferred-group-turns.ts). One row per
        -- turn, run in order of since; gone the moment the model has the prompt. turn: JSON.
        -- AUTOINCREMENT: a turn removes its row twice (prompt taken, turn
        -- over), and that id must not be another turn's by then.
        CREATE TABLE deferred_turns (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_key TEXT NOT NULL,
          since INTEGER NOT NULL,
          turn TEXT NOT NULL CHECK (json_valid(turn))
        ) STRICT;
      `);
    },
  },
  {
    version: 11,
    up(db) {
      db.exec(`
        -- What the owner did by hand in the app, until a turn of their own
        -- session has read it (src/owner-actions/). action: JSON. handed: a
        -- turn took it and may have been cut short with it.
        -- AUTOINCREMENT: a turn deletes the rows it read by id, and none of
        -- those ids may be a later action's.
        CREATE TABLE owner_actions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          at INTEGER NOT NULL,
          handed INTEGER NOT NULL DEFAULT 0,
          action TEXT NOT NULL CHECK (json_valid(action))
        ) STRICT;
      `);
    },
  },
  {
    version: 12,
    up(db) {
      db.exec(`
        -- Questions put to the owner with options (src/owner-questions/).
        -- conversation: the session key that puts it to the owner. task /
        -- task_asked_at: the task it is asked for and the time of its
        -- task_ask (NULL: the conversation's own). options: JSON, an array of
        -- { label, detail? }; recommended and picked index into it, picked as
        -- a JSON array. shown_*: the chat it was sent to and when that send
        -- began; message_ids: JSON, set once it went out.
        -- state: open | picked | typed | withdrawn (withdrawn: why).
        CREATE TABLE owner_questions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation TEXT NOT NULL,
          task TEXT,
          task_asked_at INTEGER,
          asked_at INTEGER NOT NULL,
          question TEXT NOT NULL,
          options TEXT NOT NULL CHECK (json_valid(options)),
          recommended INTEGER,
          shown_channel TEXT,
          shown_chat TEXT,
          shown_at INTEGER,
          message_ids TEXT CHECK (message_ids IS NULL OR json_valid(message_ids)),
          state TEXT NOT NULL,
          picked TEXT CHECK (picked IS NULL OR json_valid(picked)),
          withdrawn TEXT,
          answered_on TEXT,
          settled_at INTEGER
        ) STRICT;
        CREATE UNIQUE INDEX owner_questions_open ON owner_questions (COALESCE(task, conversation)) WHERE state = 'open';
        CREATE INDEX owner_questions_shown ON owner_questions (conversation, shown_at) WHERE shown_at IS NOT NULL;
      `);
    },
  },
  {
    version: 13,
    up(db) {
      // The browser request whose message settled the question. Browser
      // messages are not in the durable inbox: a start checks that this one
      // arrived, and opens the question again when it did not.
      db.exec("ALTER TABLE owner_questions ADD COLUMN answered_request TEXT");
    },
  },
];

/** Tables `tomo db dump` may print, with the column order rows are sorted by. */
export const DUMPABLE_TABLES: Readonly<Record<string, string>> = {
  meta: "key",
  pending_notes: "session_key, position",
  cron_jobs: "seq",
  subsessions: "seq",
  subsessions_state: "one",
  inbox: "seq",
};
