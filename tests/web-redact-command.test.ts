import { describe, expect, it } from "vitest";
import { MASK, redactCommand, redactDescription, redactText, redactToolInput } from "../src/web/redact-command.js";
import { growthOverFourfold, LONG_RUN_UNITS, randomStrings } from "./helpers/long-input.js";
import { showsNoMore } from "./helpers/masked.js";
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

  // Quotes only as whole values with a blank on each side: none left open, none run together with other text.
  const plainFlagPieces = [...flagPieces.filter((piece) => piece !== "\"" && piece !== "'"), " \"x y\" ", " 's3cret' "];

  const COMMAND_FLAGS = new RegExp(FLAG, "gi"), DESCRIPTION_FLAGS = new RegExp(`(?<![A-Za-z0-9-])${FLAG}`, "gi");
  it("flags written the plain way are masked as the pattern that tried every dash masked them", () => {
    for (const seed of SEEDS) for (const text of randomStrings(plainFlagPieces, 4_000, 16, seed)) expect(redactCommand(text), JSON.stringify(text)).toBe(flagsAsPattern(text, COMMAND_FLAGS));
    for (const seed of SEEDS) for (const text of randomStrings(plainFlagPieces, 4_000, 16, seed + 10)) expect(redactDescription(text), JSON.stringify(text)).toBe(flagsAsPattern(text, DESCRIPTION_FLAGS));
  });

  // The rule the readings are joined under: what the patterns as first written hid, nothing shows, with no exception.
  const MARKS = `${MASK}|<private>`;
  it("with quotes left open, values run together and lines continued, nothing shows that that pattern hid", () => {
    const pieces = [...flagPieces, "\\\n", "\\\r\n", "\\", "'s3cret'", "\"s3cret", "=s3cret", "--password", "--auth-no-x", "K=", "DB_PASS=\"my hunter2\"", "$(", ")", "&&", "export "];
    let differ = 0;
    for (const seed of SEEDS) for (const text of randomStrings(pieces, 4_000, 16, seed + 30)) {
      for (const [now, before] of [[redactCommand(text), flagsAsPattern(text, COMMAND_FLAGS)], [redactDescription(text), flagsAsPattern(text, DESCRIPTION_FLAGS)]] as const) {
        if (now === before) continue;
        differ++;
        if (!showsNoMore(now, before, MARKS)) expect.fail(`${JSON.stringify(text)}\n  hid:   ${JSON.stringify(before)}\n  shows: ${JSON.stringify(now)}`);
      }
    }
    expect(differ).toBeGreaterThan(500);
  });

  it("a private memory path is cut wherever the pattern that tried every character cut it, and in its other spellings", () => {
    const pieces = [...pathPieces, "Memory", "PRIVATE", "%2F", "%2f", "./", "."];
    let differ = 0;
    for (const seed of SEEDS) for (const text of randomStrings(pieces, 8_000, 16, seed + 40)) {
      const [now, before] = [redactText(text), privateAsPattern(text)];
      if (now === before) continue;
      differ++;
      expect(text, JSON.stringify(text)).toMatch(/memory(?:\/|%2f)(?:\.?(?:\/|%2f))*private/i);
      if (!showsNoMore(now, before, MARKS)) expect.fail(`${JSON.stringify(text)}\n  hid:   ${JSON.stringify(before)}\n  shows: ${JSON.stringify(now)}`);
    }
    expect(differ).toBeGreaterThan(500);
  });

  // Each showed a secret when the wider reading stood in the plain one's place.
  it.each([
    ["a flag that takes no value, continued onto a line that is a flag with one", "wget --user bob --auth-no-challenge \\\n  --password hunter2 https://x", `wget --user bob --auth-no-challenge ${MASK}\n  --password ${MASK} https://x`],
    ["a flag that takes no value, continued onto a line that is an assignment", "run --no-auth \\\nDB_PASS=\"my hunter2\" next", `run --no-auth ${MASK}\nDB_PASS=${MASK} next`],
    ["a quote that closes an outer string right after a quoted value", `ssh h "cli --token 'a'" && cli --password "my hunter2"`, `ssh h "cli --token ${MASK}" && cli --password ${MASK}`],
    ["a URL password that begins with digits before a #", "psql postgres://admin:2024#hunter2@db/x", `psql postgres://admin:${MASK}@db/x`],
  ])("what the plain reading masks stays masked: %s", (_name, command, expected) => {
    expect(redactCommand(command)).toBe(expected);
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
    ["on the line a backslash continues onto", "curl --token \\\n  s3cretVALUE https://example.com"],
    ["on the line a backslash continues onto, after Windows line ends", "curl --token \\\r\n  s3cretVALUE"],
    ["two continued lines down", "curl --token \\\n \\\n s3cretVALUE"],
    ["right after a quoted piece", "--token='a's3cretVALUE next"],
    ["between two quoted pieces", `--token "a"s3cretVALUE'b' next`],
    ["in a quote that never closes", `--password "s3cretVALUE and so on`],
    ["lines below a quote that never closes", `--private-key "-----BEGIN\ns3cretVALUE\nmore`],
  ])("a command's flag value is masked %s", (_where, command) => {
    expect(redactCommand(command)).not.toContain("s3cretVALUE");
  });

  it.each([
    ["right after a quoted piece", "TOKEN='a's3cretVALUE run"],
    ["between two quoted pieces", `export TOKEN="a"s3cretVALUE'b' && run`],
    ["in a quote that never closes", `TOKEN="s3cretVALUE and so on`],
  ])("an assignment's value is masked %s", (_where, command) => {
    expect(redactCommand(command)).not.toContain("s3cretVALUE");
  });

  it("a value's end is where the shell ends it: what follows stays readable", () => {
    expect(redactCommand(`run --token 'a'b"c d" --verbose file.txt`)).toBe(`run --token ${MASK} --verbose file.txt`);
    expect(redactCommand("A='x'y; B=z run && next")).toBe(`A=${MASK}; B=${MASK} run && next`);
    // The backslash is masked with the value: the plain reading takes it for the value, and what it masks stays masked.
    expect(redactCommand("curl --token \\\n  abc \\\n  --verbose")).toBe(`curl --token ${MASK}\n  ${MASK} \\\n  --verbose`);
    // A backslash that continues no line is a value like any other.
    expect(redactCommand("run --token \\x next")).toBe(`run --token ${MASK} next`);
    // Inside a quoted string the quote after a bare value closes that string: the command after it stays.
    expect(redactCommand(`curl "https://example.com/list?a=1&page=2" -o out.txt && cat out.txt`)).toBe(`curl "https://example.com/list?a=1&page=${MASK} -o out.txt && cat out.txt`);
    expect(redactCommand(`git commit -m "explain the --token flag" && git push`)).toBe(`git commit -m "explain the --token ${MASK}" && git push`);
    expect(redactCommand(`rg "auth-token value" src`)).toBe(`rg "auth-token ${MASK}" src`);
    expect(redactCommand(`echo "pass it with --password " && ls`)).toBe(`echo "pass it with --password " && ls`);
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
    ["with capitals", "cat /w/Memory/Private/SECRETNAME.md"],
    ["with a doubled slash", "cat /w/memory//private/SECRETNAME.md"],
    ["through a dot folder", "cat /w/memory/./private/SECRETNAME.md"],
    ["with the slashes percent-encoded", "open file:///w%2Fmemory%2Fprivate%2FSECRETNAME.md"],
    ["with one slash percent-encoded", "open /w/memory%2fprivate/SECRETNAME.md"],
    ["after a second mention of the folder inside it", "cat /w/memory/private/x/memory/privateSECRETNAME"],
    ["after a percent-encoded second mention", "cat /w/memory/private/x%2Fmemory/privateSECRETNAME/y"],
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
