import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { TranscriptRotator } from "../../src/sessions/transcript-rotator.js";
import { appendLinesSync, sweepStaleTempFiles } from "../../src/fs-utils.js";
import { checkRotation, type RotationFacts } from "./rewrite-checker.js";
import { disposeWorld, makeWorld, readOrNull, runOp, safeList, type RunOptions, type RunResult, type Runnable, type World } from "./rewrite-harness.js";
import { fsSeam } from "./rewrite-fs-seam.js";

/**
 * Transcript rotation under the rewrite harness: Tomo's own transcript
 * (`<stem>.jsonl`) loses its earlier months to `_archive_<stem>_<YYYY-MM>.jsonl`
 * while the daemon or a CLI appends to it. Same seam, kills, faults and
 * placements as the SDK-file scenarios; its own checker (`checkRotation`).
 */

const KEY = "dm:alex";
const ROTATE_BYTES = 200;

const activePath = (w: World) => join(w.sessionsDir, "dm_alex.jsonl");
const archivePathFor = (w: World, month: string) => join(w.sessionsDir, `_archive_dm_alex_${month}.jsonl`);

function monthStart(offset: number): Date {
  const d = new Date(Date.now());
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 3, 12));
}

let seqN = 0;
const nextSeqs = new WeakMap<World, number>();

/** Two earlier months, an unparseable line, the current month. */
function transcriptFixture(w: World): string {
  const lines: string[] = [];
  let seq = 0;
  for (const offset of [-2, -1, 0]) {
    const base = monthStart(offset).getTime();
    for (let i = 0; i < 3; i++) {
      seq++;
      lines.push(JSON.stringify({ role: i % 2 ? "assistant" : "user", content: `message ${seq}`, channel: "imessage", timestamp: base + i * 60_000, seq }));
    }
    if (offset === -1) lines.push("{\"role\":\"user\",\"content\":\"cut off");
  }
  nextSeqs.set(w, seq + 1);
  const text = `${lines.join("\n")}\n`;
  writeFileSync(activePath(w), text);
  return text;
}

function appendedLine(w: World): string {
  const seq = nextSeqs.get(w) ?? 100;
  nextSeqs.set(w, seq + 1);
  seqN++;
  return JSON.stringify({ role: "user", content: `appended ${seqN}`, channel: "telegram", timestamp: Date.now(), seq });
}

export function rotate(w: World): boolean {
  new TranscriptRotator(ROTATE_BYTES, {
    transcriptPath: () => activePath(w),
    transcriptArchivePath: (_k, month) => archivePathFor(w, month),
  }).maybeRotate(KEY);
  return true;
}

export async function runRotation(opts: RunOptions = {}): Promise<RunResult & { facts: RotationFacts }> {
  fsSeam().reset();
  const w = makeWorld();
  try {
    const original = transcriptFixture(w);
    const currentMonth = new Date(Date.now()).toISOString().slice(0, 7);
    const r = await runOp(w, "transcript", () => rotate(w), opts);
    // Recovery: the next start sweeps the sessions dir, the next message rotates again. A writer
    // that died mid-line left half of it: the store's next append ends it first (appendLinesSync),
    // as a real install's next message does; that message is not one the checker answers for.
    sweepStaleTempFiles(w.sessionsDir);
    if (r.app.partial !== undefined) appendLinesSync(activePath(w), `${appendedLine(w)}\n`);
    rotate(w);
    const recoveryMonth = new Date(Date.now()).toISOString().slice(0, 7);
    const archives: Record<string, string> = {};
    for (const name of safeList(w.sessionsDir)) {
      const m = /^_archive_dm_alex_(\d{4}-\d{2})\.jsonl$/.exec(name);
      if (m) archives[m[1]!] = readOrNull(join(w.sessionsDir, name)) ?? "";
    }
    const facts: RotationFacts = {
      original,
      appended: r.app.lines,
      ...(r.app.partial !== undefined ? { partialLeft: r.app.partial } : {}),
      final: { active: readOrNull(activePath(w)), archives, files: safeList(w.sessionsDir) },
      currentMonth,
      recoveryMonth,
    };
    return { violations: checkRotation(facts), points: r.points, ...(r.fired ? { fired: r.fired } : {}), outcome: r.outcome, facts };
  } finally {
    fsSeam().reset();
    disposeWorld(w);
  }
}

export const ROTATION: Runnable = { name: "rotation", role: "transcript", target: activePath, line: appendedLine, run: runRotation };
