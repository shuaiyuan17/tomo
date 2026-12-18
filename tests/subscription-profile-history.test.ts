import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { SubscriptionProfiles } from "../src/auth.js";
import { prepareProfileHistory } from "../src/cli/config/profile-history.js";

let root: string, history: string, profiles: SubscriptionProfiles;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tomo-profile-history-"));
  history = join(root, "default", "projects", "tomo-workspace");
  profiles = [{ name: "one", configDir: join(root, "one") }, { name: "two", configDir: join(root, "two") }];
});
afterEach(async () => rm(root, { recursive: true, force: true }));

it("links only this workspace for both profiles, including on a repeated setup", async () => {
  await prepareProfileHistory(profiles, history);
  await prepareProfileHistory(profiles, history);
  for (const { configDir } of profiles) {
    expect(await realpath(join(configDir, "projects", "tomo-workspace"))).toBe(await realpath(history));
    expect(await realpath(join(configDir, "projects"))).not.toBe(await realpath(join(root, "default", "projects")));
  }
});

it("refuses to replace a profile's existing history", async () => {
  const existing = join(profiles[1].configDir, "projects", "tomo-workspace");
  await mkdir(existing, { recursive: true });
  await writeFile(join(existing, "previous.jsonl"), "previous");
  await expect(prepareProfileHistory(profiles, history)).rejects.toThrow("points elsewhere");
  expect(await readFile(join(existing, "previous.jsonl"), "utf8")).toBe("previous");
});

it("refuses two names for the same underlying directory", async () => {
  await mkdir(profiles[0].configDir);
  await symlink(profiles[0].configDir, profiles[1].configDir, "dir");
  await expect(prepareProfileHistory(profiles, history)).rejects.toThrow("same profile");
});
