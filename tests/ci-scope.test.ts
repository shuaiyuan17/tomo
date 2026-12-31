import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ciScope } from "../scripts/ci-scope.mjs";

const edit = (path: string) => `:100644 100644 abc1234 def5678 M\t${path}\n`;
const docs = edit("docs/web-ui.md");

describe("CI scope", () => {
  it("accepts prose edits on the merge base and needs a green parent on main", () => {
    expect(ciScope("pull_request", "a", "a", docs + edit("docs/channels.md"), () => false)).toBe("docs");
    expect(ciScope("push", "a", "a", docs, (sha: string) => sha === "a")).toBe("docs");
    expect(ciScope("push", "a", "a", docs, () => false)).toBe("full");
    expect(ciScope("push", "b", "a", docs, () => true)).toBe("full");
    expect(ciScope("release", "a", "a", docs, () => true)).toBe("full");
  });

  it("keeps contracts, mixed changes, moves, mode changes and ambiguous diffs on full CI", () => {
    for (const diff of [
      "", edit("docs/configuration.md"), edit("docs/channel-journeys.md"), edit("AGENTS.md"),
      docs + edit("src/agent.ts"), docs + edit("docs/web-ui.md\nother"),
      docs.replace("100644", "120000"), docs.replace(" M", " D"), docs.replace(" M", " A"),
    ]) expect(ciScope("pull_request", "a", "a", diff, () => true), diff).toBe("full");
  });

  it("only accepts skipped suite jobs for a successful docs classification and static check", () => {
    const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    const gate = workflow.split("\n  required:\n")[1].split("run: |\n")[1];
    const passes = (mode: string, suite: string, scope = "success", checks = "success") =>
      spawnSync("bash", ["-ec", gate], { env: { MODE: mode, SUITE: suite, SCOPE: scope, STATIC: checks } }).status === 0;
    const skipped = Array(5).fill("skipped").join(" ");
    const green = Array(5).fill("success").join(" ");
    expect(passes("docs", skipped)).toBe(true);
    expect(passes("full", green)).toBe(true);
    expect(passes("full", green.replace("success", "skipped"))).toBe(false);
    expect(passes("docs", skipped.replace("skipped", "failure"))).toBe(false);
    expect(passes("docs", skipped, "failure")).toBe(false);
    expect(passes("docs", skipped, "success", "cancelled")).toBe(false);
    expect(passes("", skipped)).toBe(false);
  });
});
