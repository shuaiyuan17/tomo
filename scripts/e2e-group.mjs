/**
 * The vitest arguments for one CI runner's share of the browser tests
 * (`node scripts/e2e-group.mjs <group>`, .github/workflows/ci.yml).
 *
 * tests/e2e/ci-groups.json names the files of each group, put together by how
 * long each file takes so the runners end at about the same time. `rest` is
 * every file no group names, so a new file runs without being listed.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const groups = JSON.parse(readFileSync(join(import.meta.dirname, "..", "tests", "e2e", "ci-groups.json"), "utf8"));
const path = (name) => `tests/e2e/${name}.e2e.ts`;

/** @param {string} group */
export function e2eGroupArgs(group) {
  if (group === "rest") return Object.values(groups).flat().flatMap((name) => ["--exclude", path(name)]);
  if (!Object.hasOwn(groups, group)) throw new Error(`no group "${group}" in tests/e2e/ci-groups.json (${Object.keys(groups).join(", ")}, rest)`);
  return groups[group].map(path);
}

if (process.argv[1] === import.meta.filename) console.log(e2eGroupArgs(process.argv[2] ?? "").join(" "));
