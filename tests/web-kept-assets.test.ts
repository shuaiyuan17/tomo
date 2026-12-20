import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const stuck = vi.hoisted(() => ({ name: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, utimes: async (...args: Parameters<typeof real.utimes>) => {
    if (stuck.name && String(args[0]).endsWith(`/${stuck.name}`)) throw Object.assign(new Error("EPERM: operation not permitted, utime"), { code: "EPERM" });
    return real.utimes(...args);
  } };
});

const { keepAssets, KEPT_MS } = await import("../src/web/kept-assets.js");

/** Copies of earlier bundles for pages opened before an upgrade (src/web/kept-assets.ts). */
let root: string, dist: string, kept: string;
const DAY = 24 * 60 * 60 * 1000;
const T = Date.UTC(2026, 0, 1);
const build = (...names: string[]) => {
  rmSync(dist, { recursive: true, force: true }); mkdirSync(join(dist, "assets"), { recursive: true });
  for (const name of names) writeFileSync(join(dist, "assets", name), `// ${name}`);
};
const held = () => readdirSync(kept).filter((name) => name !== "current.json").sort();
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "tomo-kept-")); dist = join(root, "dist"); kept = join(root, "data", "kept"); });
afterEach(() => { stuck.name = ""; rmSync(root, { recursive: true, force: true }); });

it("keeps the replaced bundle's files, counted from when they were replaced, and drops them after KEPT_MS", async () => {
  build("react-1.js", "study-a.js");
  await keepAssets(dist, kept, T);
  build("react-1.js", "study-b.js");
  // The first bundle ran for a month: its pages were open until this start.
  const upgraded = T + 30 * DAY;
  await keepAssets(dist, kept, upgraded);
  expect(held()).toEqual(["react-1.js", "study-a.js", "study-b.js"]);
  expect(readFileSync(join(kept, "study-a.js"), "utf8")).toBe("// study-a.js");
  // Restarts in between do not prolong it.
  await keepAssets(dist, kept, upgraded + 3 * DAY);
  await keepAssets(dist, kept, upgraded + KEPT_MS - 1_000);
  expect(held()).toContain("study-a.js");
  await keepAssets(dist, kept, upgraded + KEPT_MS + 1_000);
  expect(held()).toEqual(["react-1.js", "study-b.js"]);
});

it("drops nothing when the list of the last bundle cannot be read, or the package has no bundle just now", async () => {
  build("study-a.js");
  await keepAssets(dist, kept, T);
  writeFileSync(join(kept, "current.json"), "{broken");
  build("study-b.js");
  await keepAssets(dist, kept, T + 30 * DAY);
  expect(held()).toEqual(["study-a.js", "study-b.js"]);
  build();
  await keepAssets(dist, kept, T + 90 * DAY);
  expect(held()).toEqual(["study-a.js", "study-b.js"]);
});

it("replaces a copy that was cut short, and leaves nothing half-written behind", async () => {
  build("study-a.js");
  await keepAssets(dist, kept, T);
  writeFileSync(join(kept, "study-a.js"), "//");
  await keepAssets(dist, kept, T + DAY);
  expect(readFileSync(join(kept, "study-a.js"), "utf8")).toBe("// study-a.js");
  expect(held()).toEqual(["study-a.js"]);
});

it("drops nothing whose time it could not move: it would be pruned while pages still use it", async () => {
  build("study-a.js");
  await keepAssets(dist, kept, T);
  build("study-b.js");
  stuck.name = "study-a.js";
  await expect(keepAssets(dist, kept, T + 30 * DAY)).rejects.toThrow(/EPERM/);
  expect(held()).toEqual(["study-a.js", "study-b.js"]);
});
