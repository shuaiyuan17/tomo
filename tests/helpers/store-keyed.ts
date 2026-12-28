import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PauseStore } from "../../src/sessions/pause-store.js";
import { SummonStore } from "../../src/sessions/summon-store.js";
import { sweepStaleTempFiles } from "../../src/fs-utils.js";
import { advance, list, readFailed, wroteAfterFailedRead, type Scenario, type StoreWorld } from "./store-harness.js";
import { checkWholeFile } from "./store-checker.js";

/**
 * The daemon's whole-file stores (`KeyedJsonFile`: `pauses.json`,
 * `summons.json`, `docs/store-invariants.md`): read once at start, rewritten
 * whole after each change, a row of the wrong shape carried verbatim, an
 * unreadable file never written.
 */

function readOrNull(path: string): string | null {
  try { return readFileSync(path, "utf-8"); } catch { return null; }
}

/** The rows of a `{ version, <field>: {...} }` file, canonical. */
function rowsOf(field: string) {
  return (text: string): string => {
    const data = JSON.parse(text) as Record<string, unknown>;
    const rows = data[field] as Record<string, unknown> | undefined;
    if (!rows || typeof rows !== "object") throw new Error("no rows");
    return JSON.stringify(Object.keys(rows).sort().map((k) => [k, rows[k]]));
  };
}

interface KeyedCtx { path: string; before: string | null }

const refs = new Map<string, string>();
const BAD_ROW = "\"telegram:-999\": \"not a row\"";

/** `field`'s file with one good row and one of the wrong shape; `op` builds the store (a start) and changes it; recovery is the next start. */
function keyedScenario(name: string, file: string, field: string, good: Record<string, unknown>, op: (path: string) => void, reopen: (path: string) => void): Scenario<KeyedCtx> {
  return {
    name,
    setup(w) {
      const path = join(w.dataDir, file);
      mkdirSync(w.dataDir, { recursive: true });
      writeFileSync(path, `{"version":1,"${field}":{${Object.entries(good).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(",")},${BAD_ROW}}}\n`);
      return { path, before: readOrNull(path) };
    },
    op: (c) => op(c.path),
    recover(c, w) {
      // The next start, two hours on: AgentMaintenance sweeps `data/` of temps an hour old as the daemon starts.
      advance(2 * 3_600_000);
      sweepStaleTempFiles(w.dataDir);
      reopen(c.path);
    },
    check(c, w, out) {
      const after = readOrNull(c.path);
      const rows = rowsOf(field);
      if (!out.planned) refs.set(name, after === null ? "absent" : rows(after));
      const expected = refs.get(name);
      if (expected === undefined) throw new Error(`${name}: run it once without a plan first`);
      return checkWholeFile({
        before: c.before,
        afterOp: after,
        after,
        allowed: [rows(c.before!), expected],
        expected,
        out: { ok: out.ok, killed: out.killed },
        unreadable: wroteAfterFailedRead(out, field),
        refused: readFailed(out, field),
        keep: [JSON.stringify(["telegram:-999", "not a row"])],
        dirNames: list(w.dataDir),
        tmpPattern: new RegExp(`^${file.replace(".", "\\.")}\\.\\d+\\.[0-9a-f-]{36}\\.tmp$`),
      }, rows);
    },
  };
}

/** What the command answers: a change the store holds unsaved is said to hold only until a restart, so it is not an ok. */
function answer(store: { hasUnsaved(): boolean }): void {
  if (store.hasUnsaved()) throw new Error("not saved: holds until a restart");
}

const GROUP_A = "telegram:-100";
const GROUP_B = "telegram:-200";

/** `/pause` in a second group. */
const PAUSE = keyedScenario("pause", "pauses.json", "pauses", { [GROUP_A]: { pausedAt: 1, pausedBy: "Bea" } },
  (path) => { const s = new PauseStore(path); s.pause(GROUP_B, "Cy", 2); answer(s); },
  (path) => { new PauseStore(path); });

/** `/resume` in the paused group. */
const RESUME = keyedScenario("resume", "pauses.json", "pauses", { [GROUP_A]: { pausedAt: 1, pausedBy: "Bea" } },
  (path) => { const s = new PauseStore(path); s.resume(GROUP_A); answer(s); },
  (path) => { new PauseStore(path); });

/** `/summon` in a second group. */
const SUMMON = keyedScenario("summon", "summons.json", "summons", { [GROUP_A]: { identity: "alex", summonedAt: 1, lastActivityAt: 1 } },
  (path) => { const s = new SummonStore(path); s.set(GROUP_B, "alex"); answer(s); },
  (path) => { new SummonStore(path); });

/** `/dismiss` of the summoned group. */
const DISMISS = keyedScenario("dismiss", "summons.json", "summons", { [GROUP_A]: { identity: "alex", summonedAt: 1, lastActivityAt: 1 } },
  (path) => { const s = new SummonStore(path); s.delete(GROUP_A); answer(s); },
  (path) => { new SummonStore(path); });

export const KEYED_SCENARIOS = { PAUSE, RESUME, SUMMON, DISMISS };

/** Is `group` paused after a fresh start? */
export function pausedAfterRestart(w: StoreWorld, group: string): boolean {
  return new PauseStore(join(w.dataDir, "pauses.json")).isPaused(group);
}
