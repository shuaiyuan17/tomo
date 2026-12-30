import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import type { TomoDb } from "../src/db/index.js";
import { TOMO_DB_MIGRATIONS } from "../src/db/schema.js";

// Root AGENTS.md: schema migrations are append only. A database that already
// ran a step never runs it again, so editing a shipped one changes nothing
// for it and splits installs into two schemas.

/** What each shipped step does to the database, as a digest. Add a line for a new step; never edit one. */
const SHIPPED: Readonly<Record<number, string>> = {
  1: "936b38bab5a9da6fdb721ec9f83be2231c13c5c8b1921b8cfbfccde8cb3fa1a2",
  2: "30b7241654e76017c8a1239954af35cf09dc493c810a559c18b54b34f209f298",
  3: "f3945d3ea4b851d261b5dabc4d2043d17dc961116a4b8c436ee220c4a1792c9f",
  4: "1d695165d39900e8e88e3bc9485f77e9390bd6eb3d9025f3a2b99e8f51a081dd",
  5: "4a2f37996564267f835b2c860e52188c09b59cf4599c5d1e23e32075eca2f7b7",
  6: "b6f532e598a2e22493ed47054af27445a2a23708cb68e27f27019a6a2befdcf6",
  7: "6bd4178a588ad95664d631f5e4c0d764039c8f24706d6f550fc06fca4d0739f8",
  8: "85f05f0aee6ccebbd4db3c651e0eadb29a86a451b2337f91f3f46ac9aa94201d",
  9: "cca0e617d1deee5a2cf52adefecff70c35dce78697958db0e6650c11f5930277",
  10: "923cbacc1c58ce17cac43ccce620056e93c7a2eb3615fabd13284a065319e74c",
  11: "11c937916c0583f3dddac8ff32fcd9ce50e37d2ab0ff8381bc538f737ca457c9",
  12: "46a4fc45416a4dd1ed3e337ec5cc0af4f28f0fc71488832c3a886937dbbb2e2d",
  13: "7b6498fca58bb9fba6a72ace5fb59919bb3f61e3b67f805c073a381c9702072a",
};

/** Every call a step makes on the database, in order: the digest is of what it does, not how its source is laid out. */
function digestOf(up: (db: TomoDb) => void): string {
  const calls: unknown[] = [];
  const db = new Proxy({}, { get: (_target, name) => (...args: unknown[]) => { calls.push([String(name), ...args]); } }) as TomoDb;
  up(db);
  return createHash("sha256").update(JSON.stringify(calls)).digest("hex");
}

it("numbers the steps 1, 2, 3, … in order, with no gap or repeat", () => {
  expect(TOMO_DB_MIGRATIONS.map((m) => m.version)).toEqual(TOMO_DB_MIGRATIONS.map((_m, i) => i + 1));
});

it("leaves every shipped step as it shipped", () => {
  for (const migration of TOMO_DB_MIGRATIONS) {
    const frozen = SHIPPED[migration.version];
    if (frozen === undefined) continue;
    expect(digestOf((db) => migration.up(db)), `migration ${migration.version} was edited: undo that and add a new migration instead`).toBe(frozen);
  }
});

it("freezes a run of steps from the first: a new one is added after the last", () => {
  const frozen = Object.keys(SHIPPED).map(Number);
  expect(frozen, "a frozen digest names a step that does not exist").toEqual(TOMO_DB_MIGRATIONS.map((m) => m.version).slice(0, frozen.length));
});
