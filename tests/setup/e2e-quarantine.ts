import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { beforeEach } from "vitest";

// Browser tests known to flake, listed in tests/e2e/quarantine.json (docs/flaky-tests.md).
// TOMO_E2E_QUARANTINE=skip (the blocking CI jobs) skips them; =only (the non-blocking CI job)
// runs only them; unset, everything runs. tests/e2e-quarantine.test.ts caps the list and its age.
const mode = process.env.TOMO_E2E_QUARANTINE;
const root = resolve(import.meta.dirname, "../..");
const listed = new Set((JSON.parse(readFileSync(resolve(root, "tests/e2e/quarantine.json"), "utf8")) as Array<{ file: string; test: string }>)
  .map((entry) => `${entry.file}\n${entry.test}`));

if (mode === "skip" || mode === "only") {
  beforeEach((context) => {
    const quarantined = listed.has(`${relative(root, context.task.file.filepath)}\n${context.task.name}`);
    if (quarantined === (mode === "skip")) context.skip(mode === "skip" ? "quarantined: tests/e2e/quarantine.json" : "not quarantined");
  });
}
