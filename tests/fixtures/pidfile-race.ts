/**
 * Child-process half of the pid-file race test. Prints one JSON line
 * describing whether this process won the pid file. Run via tsx.
 *
 *   tsx tests/fixtures/pidfile-race.ts <pidFile>
 *
 * Handshake: once its imports are loaded the child prints `ready` and reads
 * ONE line from stdin, the absolute go-time (epoch ms) the parent sends to
 * every racer once all of them are ready. The go-time is a shared barrier so
 * every racer hits `acquirePidFile` in the same millisecond — the whole point
 * is to exercise the create/EEXIST boundary concurrently, which cannot happen
 * inside a single process because the call is synchronous. (Acting on the
 * line's arrival instead would stagger the racers by six pipe writes and six
 * event-loop wake-ups.)
 */
import { acquirePidFile } from "../../src/cli/pidfile.js";

const [pidFile] = process.argv.slice(2);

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

// Spin (not sleep) up to the barrier: setTimeout granularity is worse than the
// window we are trying to hit.
while (Date.now() < target) { /* busy-wait */ }

const result = acquirePidFile(pidFile);
process.stdout.write(JSON.stringify({ pid: process.pid, ...result }) + "\n");

// The winner must stay alive until every other racer has observed it. A
// winner that exited first would leave a stale pid file, which a late-starting
// racer is then entitled to take over — a correct outcome for the code, but
// not the one this test is measuring.
//
// Rather than guess a duration, hold until the parent closes our stdin, which
// it does once it has collected every result. The timeout is only a safety
// net against an abandoned child.
if (result.ok) {
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("close", () => process.exit(0));
  setTimeout(() => process.exit(0), 60_000).unref();
}
