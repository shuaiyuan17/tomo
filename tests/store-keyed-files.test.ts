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

/**
 * K1: a failed rewrite is logged and the change lives in memory only: the
 * command answers as if it held, and a restart undoes it (K1p for /pause and
 * /resume, K1d for /dismiss, K1s for /summon; each command's own finding id).
 */
const K1: Record<string, Allowed> = { "false-ok": { id: "K1", at: ["chmod:keyed.tmp", "mkdir:other", "rename:pauses", "writeFile:keyed.tmp"] } };

const forFile = (allowed: Record<string, Allowed>, file: "pauses" | "summons", id: string): Record<string, Allowed> =>
  Object.fromEntries(Object.entries(allowed).map(([code, a]) => [code, { id, at: a.at.map((l) => l.replace(":pauses", `:${file}`)) }]));

const INJECTIONS: Array<[string, Injection, PointFilter | undefined, Record<string, Allowed>]> = [
  // A killed rewrite's temp file is swept at the next start (orphan-tmp never shows).
  ["killed before each write point", KILL_BEFORE, undefined, {}],
  ["killed after each write point", KILL_AFTER, undefined, {}],
  ["ENOSPC at each write point", ENOSPC, undefined, K1],
  ["ENOSPC, torn, at each write point", ENOSPC_TORN, undefined, K1],
  ["EACCES at each write point", EACCES, undefined, K1],
  // An unreadable file is not written: the store refuses every save until the next start.
  ["EIO at each read point", EIO, fsReadPoints, {}],
];

describe.each([
  ["/pause", KEYED_SCENARIOS.PAUSE, "pauses", "K1p"],
  ["/resume", KEYED_SCENARIOS.RESUME, "pauses", "K1p"],
  ["/summon", KEYED_SCENARIOS.SUMMON, "summons", "K1s"],
  ["/dismiss", KEYED_SCENARIOS.DISMISS, "summons", "K1d"],
] as const)("%s", (_name, s, file, id) => {
  it.each(INJECTIONS)("%s", async (_label, inj, filter, allowed) => {
    const { tally, runs } = await enumerate(s, inj, filter);
    expectStoreCodes(tally, forFile(allowed, file, id));
    expect(runs).toBeGreaterThanOrEqual(2);
  });
});
