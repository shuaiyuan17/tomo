import { describe, expect, it } from "vitest";
import { MASK, redactCommand, redactDescription, redactText, redactToolInput } from "../src/web/redact-command.js";
import { growthOverFourfold, LONG_RUN_UNITS, randomStrings } from "./helpers/long-input.js";
import { ownerToolTitle } from "../src/web/session-tools.js";
import { summarizeToolInput, summarizeToolResult } from "../src/agent/tool-summary.js";

describe("redactCommand", () => {
  it.each([
    ["assignment", "FOO=bar npm test", "bar"],
    ["sensitive variable", "export GITHUB_TOKEN=abc123 && gh pr list", "abc123"],
    ["quoted value", "API_KEY='x y z' node a.js", "x y z"],
    ["--token value", "gh auth login --token abcdef123", "abcdef123"],
    ["--password=value", "mysql --password=hunter2 -u root", "hunter2"],
    ["--api-key value", "tool --api-key k_123 run", "k_123"],
    ["Authorization header", "curl -H 'Authorization: Bearer abc.def.ghi' https://x", "abc.def.ghi"],
    ["sk- key", "echo sk-ant-api03-" + "A".repeat(20), "sk-ant-api03"],
    ["ghp_ token", "git push https://ghp_" + "a".repeat(30) + "@github.com/x", "ghp_aaaa"],
    ["tomo_web_ token", "curl ?t=tomo_web_" + "b".repeat(64), "tomo_web_bbbb"],
    ["URL token parameter", "curl 'https://x.test/api?token=t0k3n&q=1'", "t0k3n"],
    ["URL access_token / key parameters", "curl https://x.test/a?access_token=AAA111&key=KKK222", "AAA111"],
    ["private memory path", "cat ~/.tomo/workspace/memory/private/people/x.md | head", "people/x.md"],
  ])("%s", (_name, input, secret) => {
    const out = redactCommand(input);
    expect(out).not.toContain(secret);
    expect(out).toMatch(new RegExp(`${MASK}|<private>`));
  });

  it.each([
    ["FOO=bar npm test", `FOO=${MASK} npm test`],
    ["gh auth login --token abcdef123", `gh auth login --token ${MASK}`],
    ["mysql --password=hunter2 -u root", `mysql --password=${MASK} -u root`],
    ["cat ~/.tomo/workspace/memory/private/people/x.md | head", "cat <private> | head"],
    ["git status", "git status"],
  ])("exactly: %s", (input, expected) => expect(redactCommand(input)).toBe(expected));

  it("is applied to the full description before the tracker clips it, so no half value survives", async () => {
    const { TaskTracker, TASK_TEXT_LIMIT } = await import("../src/agent/task-tracker.js");
    const secret = "Z".repeat(80);
    // The secret straddles the clip point: redacting after clipping would leave its first half.
    const command = `${"x".repeat(TASK_TEXT_LIMIT - 40)} && API_TOKEN='${secret}' deploy`;
    const t = new TaskTracker(() => 0);
    t.apply({ subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "local_bash", description: command }] });
    const shown = t.list()[0].description;
    expect(shown.length).toBeLessThanOrEqual(TASK_TEXT_LIMIT + 1);
    expect(shown).not.toContain("ZZZZ");
  });
});

describe("redaction helpers", () => {
  it("redactText keeps ordinary output (a=b stays) but masks credentials", () => {
    expect(redactText("x=1 and y=2")).toBe("x=1 and y=2");
    expect(redactText("ghp_abcdefghijklmnop")).not.toContain("ghp_abcdefghijklmnop");
  });
  it("redactToolInput masks secret-named fields whole, at any depth, whatever the value looks like", () => {
    expect(redactToolInput({ password: "hunter2" })).toEqual({ password: "•••" });
    expect(redactToolInput({ headers: { Authorization: "x" } })).toEqual({ headers: { Authorization: "•••" } });
    expect(redactToolInput({ api_key: "opaque" })).toEqual({ api_key: "•••" });
    expect(redactToolInput({ config: { list: [{ "Private-Key": { n: 1 } }, { ACCESS_KEY: 42 }] }, Cookie: "a=b", sessionToken: "s", path: "/a" }))
      .toEqual({ config: { list: [{ "Private-Key": "•••" }, { ACCESS_KEY: "•••" }] }, Cookie: "•••", sessionToken: "•••", path: "/a" });
    expect(JSON.stringify(redactToolInput({ a: { b: { c: { d: { e: { f: { g: { h: { i: { j: "deep" } } } } } } } } } }))).not.toContain("deep");
  });
  it("redactToolInput masks `command` as a shell line, at any depth, keeping the keys", () => {
    const out = redactToolInput({ command: "export SECRET=v1 && run", nested: { list: ["/m/memory/private/a"] }, n: 3 });
    expect(out).toEqual({ command: "export SECRET=••• && run", nested: { list: ["<private>"] }, n: 3 });
  });
});

describe("redaction of long unbroken text", () => {
  // The patterns these rules were first written as, each tried from every character.
  const FLAG = String.raw`(--?[A-Za-z0-9-]*(?:token|password|passwd|secret|api-?key|key|auth)[A-Za-z0-9-]*)(=|\s+)("[^"]*"|'[^']*'|[^\s'"]+)`;
  // Between the rules for any text and the assignment rule, as redactCommand runs them.
  const flagsAsPattern = (text: string, flags: RegExp) => redactText(text).replace(flags, (_m, flag: string, sep: string) => `${flag}${sep}${MASK}`)
    .replace(/(^|[;&|(]\s*|\bexport\s+|\s)([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|)]*)/g, (_m, lead: string, name: string) => `${lead}${name}=${MASK}`);
  const privateAsPattern = (text: string) => text.replace(/(?:[^\s'"=]*\/)?memory\/private(?:\/[^\s'"]*)?/g, "<private>");
  const flagPieces = ["-", "--", "a", "B", "9", "key", "TOKEN", "api-key", "auth", "--token", "-p", "=", " ", "  ", "\t", "\n", "\"", "'", "x y", "/", ";", "&", "|", "(", "é", "s3cret"];
  const pathPieces = ["memory/private", "memory/", "/private", "a", "b/", "/", "=", " ", "\n", "\"", "'", ".md", "~/", "x=", ";", "é"];
  const SEEDS = [1, 2, 3];

  it("a command's flags are masked as the pattern that tried every dash masked them", () => {
    for (const seed of SEEDS) for (const text of randomStrings(flagPieces, 20_000, 16, seed)) expect(redactCommand(text), JSON.stringify(text)).toBe(flagsAsPattern(text, new RegExp(FLAG, "gi")));
  });

  it("a description's flags are masked as the pattern that tried every word start masked them", () => {
    for (const seed of SEEDS) for (const text of randomStrings(flagPieces, 20_000, 16, seed + 10)) expect(redactDescription(text), JSON.stringify(text)).toBe(flagsAsPattern(text, new RegExp(`(?<![A-Za-z0-9-])${FLAG}`, "gi")));
  });

  it("private memory paths are cut as the pattern that tried every character cut them", () => {
    for (const seed of SEEDS) for (const text of randomStrings(pathPieces, 20_000, 16, seed + 20)) expect(redactText(text), JSON.stringify(text)).toBe(privateAsPattern(text));
  });

  const long = "x".repeat(5000);
  it.each([
    ["at the start", "--token s3cretVALUE rest"],
    ["at the end", "run --token s3cretVALUE"],
    ["on a later line", "first line\nsecond --password=s3cretVALUE\nthird"],
    ["its value on the next line", "run --token\ns3cretVALUE"],
    ["tight against other text", "x--api-key=s3cretVALUE"],
    ["after a long run with no flag in it", `${long} --token s3cretVALUE`],
    ["at the end of a long run of dashes and names", `${"token-".repeat(800)}=s3cretVALUE`],
    ["quoted, with spaces", `--secret "s3cretVALUE and more" next`],
    ["twice in a row", "--token s3cretVALUE --auth-key s3cretVALUE"],
    ["right after another flag's quoted value", `--token "one"-key=s3cretVALUE`],
  ])("a command's flag value is masked %s", (_where, command) => {
    expect(redactCommand(command)).not.toContain("s3cretVALUE");
  });

  it.each([
    ["at the start", "memory/private/people/SECRETNAME.md and more"],
    ["at the end", "cat /w/memory/private/SECRETNAME.md"],
    ["on a later line", "one\ncat /w/memory/private/SECRETNAME.md\nthree"],
    ["after a long run of folders", `cat /${"a/".repeat(2500)}memory/private/SECRETNAME.md`],
    ["after a long run with no slash before it", `${long}memory/private/SECRETNAME.md`],
    ["twice in one word", "/w/memory/private/SECRETNAME.md,/w/memory/private/SECRETNAME.txt"],
    ["twice in a row", "/w/memory/private/SECRETNAME.md /w/memory/private/SECRETNAME.txt"],
    ["after an assignment", "FILE=/w/memory/private/SECRETNAME.md"],
    ["in quotes", `cat "/w/memory/private/SECRETNAME.md"`],
  ])("a private memory path is cut %s", (_where, text) => {
    expect(redactText(text)).not.toContain("SECRETNAME");
  });

  // What a live session runs on its event loop for every tool call and result.
  it.each(LONG_RUN_UNITS)("a call's title, log line and result line take time in step with a command that is a run of %j", (unit) => {
    expect(growthOverFourfold((command) => ownerToolTitle("Bash", { command }), unit)).toBeLessThan(8);
    expect(growthOverFourfold((command) => summarizeToolInput("Bash", { command }), unit)).toBeLessThan(8);
    expect(growthOverFourfold((output) => summarizeToolResult(output, "Bash"), unit)).toBeLessThan(8);
  });

  it.each(LONG_RUN_UNITS.flatMap((unit) => [["redactCommand", unit, redactCommand], ["redactDescription", unit, redactDescription], ["redactText", unit, redactText]] as const))(
    "%s takes time in step with the length of a run of %j", (_name, unit, redact) => {
      expect(growthOverFourfold(redact, unit)).toBeLessThan(8);
    });
});
