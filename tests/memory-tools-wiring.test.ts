import { afterAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// The memory tools as the tomo-internal server registers them: who gets which,
// and the per-call audience that decides what they reach.
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "tomo-test-memory-wiring-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const WS = join(ROOT, "workspace");
const MEM = join(WS, "memory");
mkdirSync(join(MEM, "private"), { recursive: true });

vi.mock("../src/config.js", () => ({
  config: { workspaceDir: WS, tomoHome: ROOT, dbPath: join(ROOT, "data", "tomo.db"), sessionsDir: join(ROOT, "data", "sessions"), sdkSessionsDir: join(ROOT, "sdk"), subsessions: {} },
  TOMO_HOME: ROOT,
}));

vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());

const { createTomoInternalMcpServer } = await import("../src/mcp/internal-server.js");
const { resolveGroupPolicy } = await import("../src/permissions/group-policy.js");
const { fakeToolPorts } = await import("./helpers/tool-ports.js");
const { MIXED_AUDIENCE_KEY } = await import("../src/agent/audience.js");
const { openTomoDb } = await import("../src/db/index.js");

/** The ledger's rows (origin, tool, path), oldest first. */
function ledger(): Array<{ origin: string; tool: string; path: string }> {
  const db = openTomoDb(join(ROOT, "data", "tomo.db"), { readOnly: true });
  try { return db.all<{ origin: string; tool: string; path: string }>("SELECT origin, tool, path FROM memory_writes ORDER BY id"); } finally { db.close(); }
}
/** What `memoryOriginFor` answers in these tests: the memory job a test says is running. */
let memoryRun: string | undefined;

type ToolResult = { content: Array<{ text: string }>; isError?: boolean };
type ToolHandle = { name: string; handler: (args: Record<string, unknown>) => Promise<ToolResult> };

function server(key: string, barred: () => boolean, steering?: () => string, parentKey?: string) {
  const ports = fakeToolPorts({
    access: {
      isPrivateMemoryBarred: barred,
      fullAccessGroup: () => undefined,
      // A group with no policy of its own: all of the shared memory.
      barredGroupAccess: () => resolveGroupPolicy("telegram:-100555", {}).barred,
      taskToolsDenied: () => [],
      mayAskOwner: () => true,
    },
    turns: {
      isOwnAudienceTurn: () => !barred(),
      ownToolRefusal: () => null,
      scopedCallerKey: (k: string) => steering?.() ?? k,
    },
    memoryOriginFor: () => memoryRun,
    sessions: { getSdkSessionId: () => undefined },
    ...(parentKey === undefined ? {} : { subsessions: { parentKeyOf: () => parentKey } }),
    permissionBroker: { requestAction: async () => ({ status: "pending", id: "r1", code: "K7Q", path: "", expiresAt: 0 }) },
  });
  const tools = (createTomoInternalMcpServer(ports, key) as unknown as { tools: ToolHandle[] }).tools;
  const call = (name: string, args: Record<string, unknown>) => tools.find((t) => t.name === name)!.handler(args);
  return { names: tools.map((t) => t.name), call };
}

const memoryNames = (names: string[]) => names.filter((n) => n.startsWith("memory_"));

describe("memory tools on the tomo-internal server", () => {
  it("the owner's DM gets all eight", () => {
    expect(memoryNames(server("dm:alex", () => false).names)).toHaveLength(8);
  });

  it("an owner's sub-session gets the reading tools plus write and append; a group-scoped one only reads", () => {
    expect(memoryNames(server("task:s1", () => false, undefined, "dm:alex").names)).toEqual(["memory_list", "memory_read", "memory_search", "memory_write", "memory_append"]);
    expect(memoryNames(server("task:s2", () => true, undefined, "telegram:-100888").names)).toEqual(["memory_list", "memory_read", "memory_search"]);
  });

  it("an owner's sub-session writes under projects/ only, marked with its id", async () => {
    const s = server("task:s9", () => false, undefined, "dm:alex");
    const made = await s.call("memory_write", { path: "projects/s9-notes.md", content: "---\ndescription: N.\n---\n- a note\n", if_version: "new" });
    expect(made.isError).toBeUndefined();
    expect(readFileSync(join(MEM, "projects", "s9-notes.md"), "utf8")).toMatch(/^---\ndescription: N\.\n---\n<!-- written by sub-session s9, \d{4}-\d{2}-\d{2} -->\n- a note\n$/);
    expect((await s.call("memory_append", { path: "projects/s9-notes.md", content: "- more" })).isError).toBeUndefined();
    for (const path of ["MEMORY.md", "s9.md", "private/s9.md", "groups/telegram_-100555/s9.md"]) {
      const r = await s.call("memory_write", { path, content: "---\ndescription: N.\n---\nx\n", if_version: "new" });
      expect(r.isError, path).toBe(true);
      expect(r.content[0].text, path).toContain("only under projects/");
    }
    const found = (await s.call("memory_search", { query: "sub-session s9" })).content[0].text;
    expect(found).toContain("projects/s9-notes.md");
  });

  it("a turn a group is part of can't use content_file: a group session, a summoned turn, a group-scoped task", async () => {
    const tmp = join(WS, "tmp");
    mkdirSync(tmp, { recursive: true });
    writeFileSync(join(tmp, "draft.md"), "---\ndescription: D.\n---\nfrom a file\n");
    const args = (path: string) => ({ path, content_file: join(tmp, "draft.md"), if_version: "new" });
    const group = await server("telegram:-100777", () => true).call("memory_write", args("groups/telegram_-100777/cf.md"));
    expect(group.isError).toBe(true);
    expect(group.content[0].text).toContain("content_file is not available on this turn");
    const summoned = await server("dm:alex", () => true, () => "telegram:-100555").call("memory_write", args("groups/telegram_-100555/cf.md"));
    expect(summoned.isError).toBe(true);
    expect(summoned.content[0].text).toContain("content_file is not available on this turn");
    expect(existsSync(join(MEM, "groups", "telegram_-100777", "cf.md"))).toBe(false);
    expect(existsSync(join(MEM, "groups", "telegram_-100555", "cf.md"))).toBe(false);
    // The owner's own turn, and the owner's task, may.
    expect((await server("dm:alex", () => false).call("memory_write", args("cf.md"))).isError).toBeUndefined();
    expect(readFileSync(join(MEM, "cf.md"), "utf8")).toBe("---\ndescription: D.\n---\nfrom a file\n");
    expect((await server("task:s10", () => false, undefined, "dm:alex").call("memory_write", args("projects/cf.md"))).isError).toBeUndefined();
  });

  it("decides the audience per call: a summoned turn on the owner's DM can't touch private/ or MEMORY.md", async () => {
    writeFileSync(join(MEM, "private", "p.md"), "---\ndescription: P.\n---\nx\n");
    writeFileSync(join(MEM, "MEMORY.md"), "# M\n");
    let summoned = true;
    const s = server("dm:alex", () => summoned);
    const read = await s.call("memory_read", { path: "private/p.md" });
    expect(read.isError).toBe(true);
    const core = await s.call("memory_append", { path: "MEMORY.md", content: "- group line" });
    expect(core.isError).toBe(true);
    expect(readFileSync(join(MEM, "MEMORY.md"), "utf8")).toBe("# M\n");
    // The same server, the owner's own turn next.
    summoned = false;
    expect((await s.call("memory_read", { path: "private/p.md" })).isError).toBeUndefined();
    expect((await s.call("memory_append", { path: "MEMORY.md", content: "- owner line" })).isError).toBeUndefined();
    expect(readFileSync(join(MEM, "MEMORY.md"), "utf8")).toBe("# M\n- owner line\n");
  });

  it("a summoned turn writes only in the steering group's folder; a mixed batch nowhere", async () => {
    let steering = "telegram:-100555";
    const s = server("dm:alex", () => true, () => steering);
    const own = await s.call("memory_write", { path: "groups/telegram_-100555/n.md", content: "---\ndescription: N.\n---\nx\n", if_version: "new" });
    expect(own.isError).toBeUndefined();
    const other = await s.call("memory_write", { path: "groups/telegram_-100666/n.md", content: "---\ndescription: N.\n---\nx\n", if_version: "new" });
    expect(other.isError).toBe(true);
    // Outside its folder: not written; put to the owner as a request in the group instead (tests/permission-actions.test.ts).
    const outside = await s.call("memory_write", { path: "shared-from-group.md", content: "---\ndescription: N.\n---\nx\n", if_version: "new" });
    expect(existsSync(join(MEM, "shared-from-group.md"))).toBe(false);
    expect(JSON.parse(outside.content[0].text).status).toBe("pending_owner");
    // Several chats in one batch: no single group, so nothing is written.
    steering = MIXED_AUDIENCE_KEY;
    expect((await s.call("memory_append", { path: "groups/telegram_-100555/n.md", content: "- more" })).isError).toBe(true);
    expect(readFileSync(join(MEM, "groups", "telegram_-100555", "n.md"), "utf8")).toBe("---\ndescription: N.\n---\nx\n");
  });

  it("a group session writes in its own folder", async () => {
    const s = server("telegram:-100777", () => true);
    expect((await s.call("memory_write", { path: "groups/telegram_-100777/n.md", content: "---\ndescription: N.\n---\nx\n", if_version: "new" })).isError).toBeUndefined();
    expect((await s.call("memory_write", { path: "groups/telegram_-100555/m.md", content: "---\ndescription: N.\n---\nx\n", if_version: "new" })).isError).toBe(true);
  });

  it("a group-scoped sub-session reads its own group's folder, not another's; an owner-scoped one reads both", async () => {
    mkdirSync(join(MEM, "groups", "telegram_-100888"), { recursive: true });
    mkdirSync(join(MEM, "groups", "telegram_-100999"), { recursive: true });
    writeFileSync(join(MEM, "groups", "telegram_-100888", "a.md"), "---\ndescription: A.\n---\nx\n");
    writeFileSync(join(MEM, "groups", "telegram_-100999", "b.md"), "---\ndescription: B.\n---\nx\n");
    const scoped = server("task:s7", () => true, undefined, "telegram:-100888");
    expect((await scoped.call("memory_read", { path: "groups/telegram_-100888/a.md" })).isError).toBeUndefined();
    expect((await scoped.call("memory_read", { path: "groups/telegram_-100999/b.md" })).isError).toBe(true);
    const owners = server("task:s8", () => false, undefined, "dm:alex");
    expect((await owners.call("memory_read", { path: "groups/telegram_-100999/b.md" })).isError).toBeUndefined();
  });

  it("keeps old versions under <tomoHome>/data/memory-history/", async () => {
    writeFileSync(join(MEM, "gone.md"), "---\ndescription: G.\n---\nbye\n");
    const s = server("dm:alex", () => false);
    const listed = (await s.call("memory_list", {})).content[0].text;
    const version = /gone\.md — G\. \(version ([0-9a-f]{12})\)/.exec(listed)![1];
    expect((await s.call("memory_delete", { path: "gone.md", if_version: version })).isError).toBeUndefined();
    expect(existsSync(join(ROOT, "data", "memory-history", "gone.md"))).toBe(true);
  });

  it("records each write in the ledger with its origin, resolved per call", async () => {
    const before = ledger().length;
    const owner = server("dm:alex", () => false);
    await owner.call("memory_write", { path: "origin-turn.md", content: "---\ndescription: O.\n---\nx\n", if_version: "new" });
    memoryRun = "pass:2026-12-13";
    await owner.call("memory_append", { path: "origin-turn.md", content: "- from the pass" });
    // A turn nobody sent (a cron job, a heartbeat): TurnScope.memoryOriginFor names it.
    memoryRun = "auto";
    await owner.call("memory_append", { path: "origin-turn.md", content: "- from a scheduled job" });
    memoryRun = undefined;
    let summoned = true;
    const dm = server("dm:alex", () => summoned, () => "telegram:-100555");
    // A summoned group's turn is the group's, even with a memory job marked live.
    memoryRun = "pass:2026-12-13";
    await dm.call("memory_write", { path: "groups/telegram_-100555/origin.md", content: "---\ndescription: O.\n---\nx\n", if_version: "new" });
    memoryRun = undefined;
    summoned = false;
    await dm.call("memory_append", { path: "origin-turn.md", content: "- owner again" });
    await server("telegram:-100777", () => true).call("memory_write", { path: "groups/telegram_-100777/origin.md", content: "---\ndescription: O.\n---\nx\n", if_version: "new" });
    await server("task:s12", () => false, undefined, "dm:alex").call("memory_write", { path: "projects/origin.md", content: "---\ndescription: O.\n---\nx\n", if_version: "new" });
    expect(ledger().slice(before)).toEqual([
      { origin: "turn", tool: "write", path: "origin-turn.md" },
      { origin: "pass:2026-12-13", tool: "append", path: "origin-turn.md" },
      { origin: "auto", tool: "append", path: "origin-turn.md" },
      { origin: "group:telegram:-100555", tool: "write", path: "groups/telegram_-100555/origin.md" },
      { origin: "turn", tool: "append", path: "origin-turn.md" },
      { origin: "group:telegram:-100777", tool: "write", path: "groups/telegram_-100777/origin.md" },
      { origin: "task:s12", tool: "write", path: "projects/origin.md" },
    ]);
  });
});
