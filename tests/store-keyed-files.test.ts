import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamFs(await importOriginal()));
vi.mock("../src/sleep.js", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamSleep(await importOriginal()));
vi.mock("../src/db/sqlite.js", async (importOriginal) => (await import("./helpers/store-db-seam.js")).seamSqlite(await importOriginal()));

import { EACCES, EIO, ENOSPC, ENOSPC_TORN, enumerate, expectStoreCodes, fsReadPoints, KILL_AFTER, KILL_BEFORE, type Allowed, type Injection, type PointFilter } from "./helpers/store-harness.js";
import { KEYED_SCENARIOS } from "./helpers/store-keyed.js";

/**
 * `pauses.json` and `summons.json` (KeyedJsonFile): `/pause`, `/resume`,
 * `/summon`, `/dismiss`, each a start (the file read) and one change (the
 * file rewritten whole), killed before and after each write point, each
 * write failed, each read failed; then the next start reads it
 * (docs/store-invariants.md).
 */

vi.setConfig({ testTimeout: 60_000 });
beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); });

/** N3: a killed rewrite leaves its temp file in `data/`, which nothing sweeps. */
const N3_BEFORE: Record<string, Allowed> = { "orphan-tmp": { id: "N3", at: ["chmod:keyed.tmp", "rename:pauses"] } };
const N3_AFTER: Record<string, Allowed> = { "orphan-tmp": { id: "N3", at: ["chmod:keyed.tmp", "writeFile:keyed.tmp"] } };
/** K1: a failed rewrite is logged and the change lives in memory only: the command answers as if it held, and a restart undoes it. */
const K1: Record<string, Allowed> = { "false-ok": { id: "K1", at: ["chmod:keyed.tmp", "mkdir:other", "rename:pauses", "writeFile:keyed.tmp"] } };

const forFile = (allowed: Record<string, Allowed>, file: "pauses" | "summons"): Record<string, Allowed> =>
  Object.fromEntries(Object.entries(allowed).map(([code, a]) => [code, { ...a, at: (a.at as string[]).map((l) => l.replace(":pauses", `:${file}`)) }]));

const INJECTIONS: Array<[string, Injection, PointFilter | undefined, Record<string, Allowed>]> = [
  ["killed before each write point", KILL_BEFORE, undefined, N3_BEFORE],
  ["killed after each write point", KILL_AFTER, undefined, N3_AFTER],
  ["ENOSPC at each write point", ENOSPC, undefined, K1],
  ["ENOSPC, torn, at each write point", ENOSPC_TORN, undefined, K1],
  ["EACCES at each write point", EACCES, undefined, K1],
  // An unreadable file is not written: the store refuses every save until the next start.
  ["EIO at each read point", EIO, fsReadPoints, {}],
];

describe.each([
  ["/pause", KEYED_SCENARIOS.PAUSE, "pauses"],
  ["/resume", KEYED_SCENARIOS.RESUME, "pauses"],
  ["/summon", KEYED_SCENARIOS.SUMMON, "summons"],
  ["/dismiss", KEYED_SCENARIOS.DISMISS, "summons"],
] as const)("%s", (_name, s, file) => {
  it.each(INJECTIONS)("%s", async (_label, inj, filter, allowed) => {
    const { tally, runs } = await enumerate(s, inj, filter);
    expectStoreCodes(tally, forFile(allowed, file));
    expect(runs).toBeGreaterThanOrEqual(2);
  });
});
