import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * How CI gets its browser (.github/actions/install-browser): one action for
 * every job that needs one, with a limit on each fetch, and a cache that only
 * runs outside pull requests write.
 */
const root = join(import.meta.dirname, "..");
const workflows = readdirSync(join(root, ".github/workflows")).map((name) => ({ name, text: readFileSync(join(root, ".github/workflows", name), "utf8") }));
const action = readFileSync(join(root, ".github/actions/install-browser/action.yml"), "utf8");
/** The steps of the action, each from its `- ` to the next. */
const steps = action.slice(action.indexOf("  steps:")).split(/\n(?= {4}- )/).slice(1);

describe("CI's browser install", () => {
  it("no workflow installs a browser by itself, and the browser tests' jobs use the action", () => {
    expect(workflows.filter(({ text }) => /playwright install/.test(text)).map(({ name }) => name)).toEqual([]);
    const using = (name: string) => workflows.find((w) => w.name === name)!.text.match(/uses: \.\/\.github\/actions\/install-browser/g) ?? [];
    expect(using("ci.yml")).toHaveLength(2);
    expect(using("nightly.yml")).toHaveLength(2);
  });

  it("every fetch from the network has a limit", () => {
    const fetches = action.split("\n").filter((line) => /npx .*playwright install/.test(line) && !line.includes("--dry-run"));
    expect(fetches).toHaveLength(2);
    for (const line of fetches) expect(line).toMatch(/timeout --kill-after=\d+ "\$1" npx/);
  });

  it("a pull request's run reads the cache and never writes it", () => {
    expect(action).not.toMatch(/uses: actions\/cache@/);
    const saves = steps.filter((step) => step.includes("actions/cache/save@"));
    expect(saves).toHaveLength(2);
    for (const step of saves) expect(step).toMatch(/if: .*github\.event_name != 'pull_request'/);
  });

  it("kept packages count only when dpkg has every package Playwright asks for, after a fetch too", () => {
    const packages = steps.find((step) => step.includes("name: System packages"))!;
    expect(packages).toMatch(/if installed; then exit 0; fi/);
    expect(packages).toMatch(/\n +installed\n +sudo chown/);
    expect(packages).not.toMatch(/\|\| sudo dpkg -i/);
  });

  it("a slow WebKit download fits inside its job's limit", () => {
    const nightly = workflows.find((w) => w.name === "nightly.yml")!.text;
    const job = nightly.slice(nightly.indexOf("  e2e-webkit:"));
    const limit = Number(/timeout-minutes: (\d+)/.exec(job)![1]) * 60, slow = Number(/slow-limit: (\d+)/.exec(job)![1]);
    expect(slow).toBeGreaterThanOrEqual(33 * 60);
    expect(limit - slow).toBeGreaterThanOrEqual(30 * 60);
  });

  it("the keys change with Playwright's version, and the packages' with the runner image too", () => {
    const keys = steps.filter((step) => step.includes("actions/cache/restore@")).map((step) => /key: (.*)/.exec(step)![1]);
    expect(keys).toHaveLength(2);
    for (const key of keys) expect(key).toContain("steps.key.outputs.playwright");
    expect(keys.filter((key) => key!.includes("steps.key.outputs.image"))).toHaveLength(1);
  });
});
