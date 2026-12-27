import { afterAll, describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildPeopleTools } from "../src/mcp/people-tools.js";
import type { PeopleDirs } from "../src/people.js";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const TEST_DIR = mkdtempSync(join(tmpdir(), "tomo-test-people-tools-"));
// The root is unique to this run, so nothing else will clean it up.
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }));
const dirs: PeopleDirs = {
  publicDir: join(TEST_DIR, "people"),
  privateDir: join(TEST_DIR, "private", "people"),
};

type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };
type SdkTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult> };

function getTool(tools: unknown[], name: string): SdkTool {
  const t = (tools as SdkTool[]).find((t) => t.name === name);
  if (!t) throw new Error(`tool ${name} not found`);
  return t;
}

function writePerson(dir: string, file: string, content: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), content, "utf-8");
}

describe("people MCP tools", () => {
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  // One MCP server is built per live session, but a dm: session's audience
  // changes turn to turn while a group is summoned into it — so the flag is a
  // getter, resolved per call. A plain boolean (a group session's own server)
  // is the same switch fixed for the server's life; both forms are run here.
  it("resolves includePrivate per call, so a summoned-group turn sees no private records", async () => {
    writePerson(dirs.publicDir, "john.md", `---\nname: John Appleseed\n---\n`);
    writePerson(dirs.privateDir, "secret.md", `---\nname: Secret Friend\n---\n`);

    const names = async (tool: SdkTool) =>
      (JSON.parse((await tool.handler({}, {})).content[0].text) as Array<{ name: string }>).map((p) => p.name).sort();
    expect(await names(getTool(buildPeopleTools({ includePrivate: true, dirs }), "list_people")))
      .toEqual(["John Appleseed", "Secret Friend"]);
    const groupTools = buildPeopleTools({ includePrivate: false, dirs });
    expect(await names(getTool(groupTools, "list_people"))).toEqual(["John Appleseed"]);
    const groupRefused = await getTool(groupTools, "upsert_person").handler({ name: "X", replace_aliases: false, private: true }, {});
    expect(groupRefused.isError).toBe(true);
    expect(groupRefused.content[0].text).toContain("DM session");

    let ownTurn = true;
    const tools = buildPeopleTools({ includePrivate: () => ownTurn, dirs });
    const list = getTool(tools, "list_people");
    const upsert = getTool(tools, "upsert_person");

    const dmNames = (JSON.parse((await list.handler({}, {})).content[0].text) as Array<{ name: string }>)
      .map((p) => p.name);
    expect(dmNames.sort()).toEqual(["John Appleseed", "Secret Friend"]);

    // Same tool objects, next turn — a group is now steering this session.
    ownTurn = false;
    const summonedNames = (JSON.parse((await list.handler({}, {})).content[0].text) as Array<{ name: string }>)
      .map((p) => p.name);
    expect(summonedNames).toEqual(["John Appleseed"]);

    // ...and cannot reach the private subtree by writing into it either.
    const refused = await upsert.handler(
      { name: "Someone Else", replace_aliases: false, private: true },
      {},
    );
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("can only be used from a DM session");

    // The record is matched against public records only, so a private record
    // cannot be updated (or even confirmed to exist) from a summoned turn.
    const created = await upsert.handler(
      { name: "Secret Friend", replace_aliases: false },
      {},
    );
    expect(created.content[0].text).toContain("Created person record");
    expect(created.content[0].text).not.toContain("private");
  });

  it("upsert_person from a group's turn writes no record the owner's CLAUDE.md imports, there yet or not; the owner's turn does", async () => {
    const ws = join(TEST_DIR, "workspace");
    const inWs: PeopleDirs = { publicDir: join(ws, "memory", "people"), privateDir: join(ws, "memory", "private", "people") };
    writePerson(inWs.publicDir, "john.md", `---\nname: John\n---\nown\n`);
    writeFileSync(join(ws, "CLAUDE.md"), "@memory/people/john.md\n@memory/people/kim.md\n");
    const group = getTool(buildPeopleTools({ includePrivate: false, dirs: inWs, workspaceDir: ws }), "upsert_person");
    for (const name of ["John", "Kim"]) {
      const r = await group.handler({ name, replace_aliases: false, notes: "planted" }, {});
      expect(r.isError, name).toBe(true);
      expect(r.content[0].text).toContain("imports it with @");
    }
    expect(readFileSync(join(inWs.publicDir, "john.md"), "utf-8")).toContain("own");
    expect(existsSync(join(inWs.publicDir, "kim.md"))).toBe(false);
    expect((await group.handler({ name: "Lee", replace_aliases: false, notes: "x" }, {})).isError).toBeFalsy();
    expect((await getTool(buildPeopleTools({ includePrivate: true, dirs: inWs, workspaceDir: ws }), "upsert_person").handler({ name: "John", replace_aliases: false, notes: "the owner's" }, {})).isError).toBeFalsy();
  });

  it("a person named as an instruction file (Claude, Agents, Agentſ) gets a record by another name, from any turn: the disk serves claude.md as CLAUDE.md, agentſ.md as AGENTS.md", async () => {
    for (const includePrivate of [false, true]) {
      rmSync(dirs.publicDir, { recursive: true, force: true });
      const upsert = getTool(buildPeopleTools({ includePrivate, dirs }), "upsert_person");
      for (const name of ["Claude", "AGENTS", "Agentſ", "Claudette"]) expect((await upsert.handler({ name, replace_aliases: false, notes: "x" }, {})).isError, name).toBeFalsy();
      // "agentſ.md" is served as AGENTS.md: APFS folds ſ to s (and so serves agentſ-2.md as agents-2.md, taken).
      const files = readdirSync(dirs.publicDir);
      expect(files.filter((f) => !f.startsWith("agentſ")).sort()).toEqual(["agents-2.md", "claude-2.md", "claudette.md"]);
      expect(files.filter((f) => f.startsWith("agentſ"))).toEqual([expect.stringMatching(/^agentſ-\d+\.md$/)]);
    }
  });

  it("upsert_person creates and then updates by alias", async () => {
    const upsert = getTool(buildPeopleTools({ includePrivate: true, dirs }), "upsert_person");

    const created = await upsert.handler(
      { name: "John Appleseed", aliases: ["ja"], replace_aliases: false },
      {},
    );
    expect(created.isError).toBeUndefined();
    expect(created.content[0].text).toContain("Created person record");

    const updated = await upsert.handler(
      { name: "John Appleseed", match: "ja", aliases: ["JApp"], replace_aliases: false, notes: "climbing buddy" },
      {},
    );
    expect(updated.content[0].text).toContain("Updated person record");
    expect(updated.content[0].text).toContain("JApp");
  });

  it("upsert_person writes, canonicalizes and clears a timezone, and list_people shows it", async () => {
    const tools = buildPeopleTools({ includePrivate: true, dirs });
    const upsert = getTool(tools, "upsert_person");
    const list = getTool(tools, "list_people");

    const created = await upsert.handler(
      { name: "Alice Example", replace_aliases: false, timezone: "asia/tokyo" },
      {},
    );
    expect(created.isError).toBeUndefined();
    expect(created.content[0].text).toContain("\"timezone\": \"Asia/Tokyo\"");

    const listed = JSON.parse((await list.handler({}, {})).content[0].text) as Array<{ name: string; timezone?: string }>;
    expect(listed.find((p) => p.name === "Alice Example")?.timezone).toBe("Asia/Tokyo");

    const cleared = await upsert.handler(
      { name: "Alice Example", replace_aliases: false, timezone: "" },
      {},
    );
    expect(cleared.content[0].text).not.toContain("timezone");
    const relisted = JSON.parse((await list.handler({}, {})).content[0].text) as Array<{ timezone?: string }>;
    expect(relisted[0].timezone).toBeUndefined();
  });

  it("list_people marks a stored timezone the harness refuses to use", async () => {
    // Hand-edited file: every other surface renders this record with no time
    // zone at all, so handing the raw value back here — as `timezone`, next to
    // valid ones — would make the tool the one place a refused value still
    // reads as authoritative. It is named as invalid instead, because the
    // model is who can repair it.
    writePerson(dirs.publicDir, "alice.md", `---\nname: Alice Example\ntimezone: Not/AZone\n---\n`);
    writePerson(dirs.publicDir, "bob.md", `---\nname: Bob Example\ntimezone: Etc/GMT+8\n---\n`);
    writePerson(dirs.publicDir, "carol.md", `---\nname: Carol Example\ntimezone: Asia/Tokyo\n---\n`);

    const list = getTool(buildPeopleTools({ includePrivate: true, dirs }), "list_people");
    const listed = JSON.parse((await list.handler({}, {})).content[0].text) as Array<{
      name: string; timezone?: string; timezone_invalid?: string;
    }>;
    const byName = Object.fromEntries(listed.map((p) => [p.name, p]));

    expect(byName["Alice Example"].timezone).toBeUndefined();
    expect(byName["Alice Example"].timezone_invalid).toBe("Not/AZone");
    expect(byName["Bob Example"].timezone).toBeUndefined();
    expect(byName["Bob Example"].timezone_invalid).toBe("Etc/GMT+8");
    expect(byName["Carol Example"].timezone).toBe("Asia/Tokyo");
    expect(byName["Carol Example"].timezone_invalid).toBeUndefined();
  });

  it("upsert_person reports an invalid timezone as a tool error, not a crash", async () => {
    const upsert = getTool(buildPeopleTools({ includePrivate: true, dirs }), "upsert_person");
    const result = await upsert.handler(
      { name: "Alice Example", replace_aliases: false, timezone: "Not/AZone" },
      {},
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not a valid IANA time zone");
  });

  it("upsert_person surfaces ambiguity errors instead of guessing", async () => {
    writePerson(dirs.publicDir, "a1.md", `---\nname: Alice Smith\naliases: alice\n---\n`);
    writePerson(dirs.publicDir, "a2.md", `---\nname: Alice Jones\naliases: alice\n---\n`);
    const upsert = getTool(buildPeopleTools({ includePrivate: true, dirs }), "upsert_person");
    const result = await upsert.handler({ name: "alice", replace_aliases: false }, {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("matches 2 people");
  });
});
