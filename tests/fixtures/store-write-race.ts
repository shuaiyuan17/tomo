/**
 * Child-process half of the store contention tests. Loads a store, waits on a
 * shared time barrier, makes ONE edit, and prints a JSON line. Run via tsx.
 *
 *   tsx tests/fixtures/store-write-race.ts cron|sessions <path> <index>
 *
 * Handshake: once the store is constructed the child prints `ready` and reads
 * ONE line from stdin, the absolute go-time (epoch ms) the parent sends to
 * every racer once all of them are ready, then spins up to it.
 *
 * The store is constructed BEFORE the barrier on purpose: every racer then
 * holds a snapshot that predates the others' writes, which is exactly the
 * read-modify-write the lock (or, for cron, the database's write
 * transaction) has to serialise. It cannot be staged
 * inside one process — every store API here is synchronous, so an in-process
 * "race" is always serialised by the interpreter.
 *
 * `new CronStore(path)` opens nothing (the database is opened lazily), so in
 * cron mode every racer opens a FRESH tomo.db at the go-time: the only test of
 * several processes switching a new database to WAL at once.
 */
import { CronStore } from "../../src/cron/store.js";
import { SessionStore } from "../../src/sessions/store.js";
import { join } from "node:path";

const [mode, path, index] = process.argv.slice(2);
const i = Number(index);

const cron = mode === "cron" ? new CronStore(path) : null;
const sessions = mode === "sessions" ? new SessionStore(path, 20, join(path, "sdk")) : null;
const key = `telegram:${i}`;

function readLine(): Promise<string> {
  return new Promise((resolve) => {
    let buf = "";
    const onData = (chunk: Buffer): void => {
      buf += String(chunk);
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      process.stdin.off("data", onData);
      process.stdin.pause();
      resolve(buf.slice(0, nl));
    };
    process.stdin.on("data", onData);
  });
}

process.stdout.write("ready\n");
const target = Number(await readLine());

// Spin, not sleep: setTimeout granularity is worse than the window under test.
while (Date.now() < target) { /* busy-wait */ }

let error: string | null = null;
try {
  if (cron) {
    cron.add({
      name: `job-${i}`,
      schedule: { kind: "every", everyMs: 3_600_000 },
      message: `m-${i}`,
      sessionKey: key,
    });
  } else {
    sessions!.setChatTitle(key, `Title ${i}`);
  }
} catch (err) {
  error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

process.stdout.write(JSON.stringify({ pid: process.pid, index: i, error }) + "\n");
