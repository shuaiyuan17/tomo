import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// `memory.visible` / `memory.core` in a group's policy (#1075), through the
// agent: the memory tools, the people tools, the prompt a group session is
// built with, a change to it, and /summon. The guards' side (file tools,
// attachments, the shell) is tests/group-memory-view-sandbox.test.ts; the
// prompt's own text tests/group-memory-view-prompt.test.ts.
// ---------------------------------------------------------------------------

vi.mock("node:fs", async (importOriginal) =>
  (await import("./helpers/sandbox-exec.js")).fsWithSandboxPresence(await importOriginal()));
vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { installAgentTestHooks, mockSdk, mockWorkspace } from "./helpers/agent-harness.js";
import { sandboxPresence } from "./helpers/sandbox-exec.js";
import { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } from "../src/agent/bash-sandbox.js";
import { DM, GROUP, boot, call, setPolicies, stopAll, telegramGroup, text, workspace, type AgentInstance } from "./helpers/group-session.js";
import { groupPolicyProblems } from "../src/permissions/policy-config.js";
import { canonicalPolicy } from "../src/permissions/policy-levels.js";
import { groupMemoryDir } from "../src/workspace/memory-index.js";
import type { GroupPolicyEntry } from "../src/permissions/policy-config.js";

installAgentTestHooks();
beforeEach(() => {
  sandboxPresence.reset();
  sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
});
afterEach(stopAll);

const VIEW: Record<string, GroupPolicyEntry> = { [GROUP]: { memory: { visible: ["work/"], core: false } } };

function seed(): void {
  const mem = join(workspace(), "memory");
  const put = (rel: string, body: string) => { mkdirSync(join(mem, rel, ".."), { recursive: true }); writeFileSync(join(mem, rel), body); };
  put("MEMORY.md", "- CORE-LINE\n");
  put("work/a.md", "---\ndescription: work\n---\n- WORK-NOTE\n");
  put("infra/b.md", "---\ndescription: infra\n---\n- INFRA-SECRET\n");
  put(`${groupMemoryDir(GROUP)}/g.md`, "---\ndescription: own\n---\n- OWN-NOTE\n");
}

const memoryCall = (agent: AgentInstance, name: string, args: Record<string, unknown>) => call(agent, GROUP, [[GROUP]], name, args);

describe("the memory tools", () => {
  it("unset: read, list and search every shared folder and MEMORY.md, as before", async () => {
    const agent = await boot({});
    seed();
    expect(text(await memoryCall(agent, "memory_read", { path: "infra/b.md" }))).toContain("INFRA-SECRET");
    expect(text(await memoryCall(agent, "memory_read", { path: "MEMORY.md" }))).toContain("CORE-LINE");
    expect(text(await memoryCall(agent, "memory_list", {}))).toContain("infra/b.md");
    expect(text(await memoryCall(agent, "memory_search", { query: "INFRA-SECRET" }))).toContain("infra/b.md");
  });

  it("with it: the folders it names and its own; nothing else is read, listed, searched or written", async () => {
    const agent = await boot(VIEW);
    seed();
    expect(text(await memoryCall(agent, "memory_read", { path: "work/a.md" }))).toContain("WORK-NOTE");
    expect(text(await memoryCall(agent, "memory_read", { path: `${groupMemoryDir(GROUP)}/g.md` }))).toContain("OWN-NOTE");
    for (const path of ["infra/b.md", "MEMORY.md"]) {
      const r = await memoryCall(agent, "memory_read", { path });
      expect([r.isError, text(r)], path).toEqual([true, expect.stringContaining("not open to this group")]);
    }
    const listed = text(await memoryCall(agent, "memory_list", {}));
    expect(listed).toContain("work/a.md");
    expect(listed).not.toContain("infra");
    expect((await memoryCall(agent, "memory_list", { prefix: "infra/" })).isError).toBe(true);
    // groups/, above its own folder: listed, with only that folder in it.
    const groups = await memoryCall(agent, "memory_list", { prefix: "groups" });
    expect([groups.isError, text(groups)]).toEqual([undefined, expect.stringContaining(`${groupMemoryDir(GROUP)}/g.md`)]);
    expect(text(await memoryCall(agent, "memory_search", { query: "WORK-NOTE" }))).toContain("work/a.md");
    for (const query of ["INFRA-SECRET", "CORE-LINE"]) expect(text(await memoryCall(agent, "memory_search", { query })), query).toMatch(/^No match/);
    // A write outside its folder is not even put to the owner: it would land where the group cannot see.
    const written = await memoryCall(agent, "memory_write", { path: "infra/c.md", content: "---\ndescription: x\n---\n- x\n", if_version: "new" });
    expect([written.isError, text(written)]).toEqual([true, expect.stringContaining("not open to this group")]);
    // The owner's own turn is not held to it.
    expect(text(await call(agent, DM, [["dm"]], "memory_read", { path: "infra/b.md" }))).toContain("INFRA-SECRET");
  });

  it("with it, without people/: the people registry is closed to the group", async () => {
    const agent = await boot(VIEW);
    expect((await memoryCall(agent, "list_people", {})).isError).toBe(true);
    expect((await memoryCall(agent, "upsert_person", { name: "Kim" })).isError).toBe(true);
    const open = await boot({ [GROUP]: { memory: { visible: ["work/", "people/"] } } });
    expect((await call(open, GROUP, [[GROUP]], "list_people", {})).isError).toBeFalsy();
  });
});

describe("the session", () => {
  it("unset: a group's prompt is built as before, with no view", async () => {
    const agent = await boot({});
    await telegramGroup(agent).say();
    expect(mockWorkspace.lastBuildOptions).toMatchObject({ isGroup: true });
    expect(mockWorkspace.lastBuildOptions).not.toHaveProperty("memoryView");
  });

  it("with it: the prompt is built with the view, not recorded, and a change resumes the session with the new one", async () => {
    const agent = await boot(VIEW);
    const { say } = telegramGroup(agent);
    await say();
    expect(mockWorkspace.lastBuildOptions).toMatchObject({ isGroup: true, memoryView: { visible: ["work"], core: false } });
    const built = () => mockSdk.optionsBySession.filter((o) => o.sessionKey === GROUP);
    expect((built()[0]!.options as { systemPrompt: { snapshot?: boolean } }).systemPrompt.snapshot).toBe(false);
    setPolicies({ [GROUP]: { memory: { visible: ["work/", "people/"], core: false } } });
    await say();
    expect(built()).toHaveLength(2);
    expect((built()[1]!.options as { resume?: string }).resume).toBeTruthy();
    expect(mockWorkspace.lastBuildOptions).toMatchObject({ memoryView: { visible: ["work", "people"] } });
  });

  it("with it: the group is not summoned into the owner's chat, whose prompt shows all of memory", async () => {
    const agent = await boot(VIEW);
    const { tg } = telegramGroup(agent);
    await tg.simulateCommand("summon", GROUP.slice("telegram:".length), "Alex", undefined, "12345");
    expect(tg.sent.at(-1)?.text).toContain("cannot be summoned");
    const free = await boot({});
    const other = telegramGroup(free);
    await other.tg.simulateCommand("summon", GROUP.slice("telegram:".length), "Alex", undefined, "12345");
    expect(other.tg.sent.at(-1)?.text).not.toContain("cannot be summoned");
  });

  it("a summon from before the limit ends at the group's next message, which goes to its own session", async () => {
    const agent = await boot({});
    const { tg, say } = telegramGroup(agent);
    await tg.simulateCommand("summon", GROUP.slice("telegram:".length), "Alex", undefined, "12345");
    const sessions = () => mockSdk.optionsBySession.map((o) => o.sessionKey);
    await say();
    expect(sessions().at(-1)).toBe(DM);
    setPolicies(VIEW);
    await say();
    expect(sessions().at(-1)).toBe(GROUP);
  });
});

describe("the check", () => {
  it("refuses a folder that is not under memory/, private memory or groups, and a way round it", () => {
    const codes = (entry: GroupPolicyEntry) => groupPolicyProblems(entry).map((p) => p.code);
    expect(codes({ memory: { visible: ["work/", "projects/a"] } })).toEqual([]);
    for (const folder of ["/abs", "../up", "memory/work", "private/", "groups/x", ".hidden", "~/x", ""]) expect(codes({ memory: { visible: [folder] } }), folder).not.toEqual([]);
    expect(codes({ preset: "unsandboxed", memory: { core: false } })).toContain("memory_unsandboxed");
    expect(codes({ localhost: true, privateMemory: "not-loaded", memory: { visible: ["work"] } })).toContain("memory_localhost");
    expect(codes({ preset: "owner", memory: { visible: ["work"] } })).toEqual(["owner_alone"]);
    expect(canonicalPolicy({ memory: { visible: ["work/"] } })).toEqual({ memory: { visible: ["work"] } });
    expect(canonicalPolicy({ memory: { core: true } })).toEqual({});
  });
});
