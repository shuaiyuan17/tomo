import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `tomoTools.deny` and `fileWrite` in a group's policy, and preset `qa`: a
// tool turned off is not in the group session's list AND is refused when
// called (summoned into the owner's chat, by a subagent, after a change).
// Unset, a group has every tool and can write.

vi.mock("node:fs", async (importOriginal) =>
  (await import("./helpers/sandbox-exec.js")).fsWithSandboxPresence(await importOriginal()));
vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { drainQueue, installAgentTestHooks, makeMsg, mockSdk, waitFor, agentInternals } from "./helpers/agent-harness.js";
import { sandboxPresence } from "./helpers/sandbox-exec.js";
import { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } from "../src/agent/bash-sandbox.js";
import { DM, GROUP, OTHER, boot, call, denied, judge, optionsOf, reasonOf, setPolicies, stopAll, telegramGroup, text, toolNames, workspace } from "./helpers/group-session.js";
import { GROUP_POLICY_PRESETS, PLACES_AS_TYPED, QA_DENIED_TOMO_TOOLS, TOMO_TOOL_NAMES, groupPolicyProblems, policySettings } from "../src/permissions/policy-config.js";
import { canonicalPolicy } from "../src/permissions/policy-levels.js";
import { parseGroupPolicies } from "../src/config-group-policies.js";

installAgentTestHooks();
beforeEach(() => {
  sandboxPresence.reset();
  sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
});
afterEach(stopAll);

const note = () => `${workspace()}/notes.txt`;
/** The profile's allow of the workspace for writing (paths there are resolved: /private/tmp/…). */
const WRITES_WORKSPACE = /\(allow file-read\* file-write\* \(subpath "[^"]*\/workspace"\)\)/;

describe("unset", () => {
  it("a group has the same tools, file writes and shell as before", async () => {
    const agent = await boot({ [OTHER]: { subsessions: false } });
    const { say } = telegramGroup(agent);
    await say();
    // The tools of a group with no policy at all, and of one whose policy says nothing of them, are the same list.
    expect(toolNames(agent, GROUP)).toEqual(toolNames(agent, OTHER));
    expect(toolNames(agent, GROUP)).toEqual(expect.arrayContaining(["send_message", "schedule_create", "todo_add", "memory_write", "memory_append"]));
    expect(optionsOf(GROUP).disallowedTools).toEqual(["AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "ScheduleWakeup", "CronCreate", "CronList", "CronDelete", "ListAgents"]);
    expect(denied(await judge(GROUP, "Write", { file_path: note(), content: "x" }))).toBe(false);
    expect(denied(await judge(GROUP, "mcp__tomo-internal__send_message", { target: "owner", message: "hi" }))).toBe(false);
    const shell = await judge(GROUP, "Bash", { command: "true" });
    // The workspace stays writable to the sandboxed shell.
    expect("command" in shell && shell.command).toMatch(WRITES_WORKSPACE);
  });

  it("the settings of a policy without the new keys are what they were", () => {
    for (const preset of ["sandboxed", "work", "unsandboxed", "owner"] as const) {
      expect(GROUP_POLICY_PRESETS[preset].tomoToolsDeny).toEqual([]);
      expect(GROUP_POLICY_PRESETS[preset].fileWrite).toBe(true);
    }
    expect(canonicalPolicy({ shell: "off" })).toEqual({ shell: "off" });
  });
});

describe("tomoTools.deny", () => {
  const POLICY = { [GROUP]: { tomoTools: { deny: ["task_spawn", "send_message", "schedule_create", "memory_write"] } } };

  it("leaves the tools out of the group's list and refuses a call to one", async () => {
    const agent = await boot(POLICY);
    const { say } = telegramGroup(agent);
    await say();
    const names = toolNames(agent, GROUP);
    for (const name of ["send_message", "schedule_create", "memory_write"]) expect(names, name).not.toContain(name);
    expect(names).toContain("memory_read");
    expect(names).toContain("schedule_list");
    // Called anyway (the CLI's own name, a subagent's call): refused by the gate, which reads the policy as it is.
    const refused = await judge(GROUP, "mcp__tomo-internal__send_message", { target: "owner", message: "hi" });
    expect(reasonOf(refused)).toContain("send_message is turned off for this group");
    expect(denied(await judge(GROUP, "mcp__tomo-internal__memory_write", { path: "groups/x/a.md", content: "x", if_version: "new" }))).toBe(true);
    expect(denied(await judge(GROUP, "mcp__tomo-internal__memory_read", { path: "a.md" }))).toBe(false);
  });

  it("is refused also on a turn the group steers in the owner's chat, and not on the owner's own", async () => {
    const agent = await boot(POLICY);
    const tg = telegramGroup(agent, "12345");
    await tg.tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: "hi" }));
    await drainQueue(agent);
    // The owner's DM has the tool in its list; the summoned group's turn is held to the group's policy.
    expect(toolNames(agent, DM)).toContain("send_message");
    expect(denied(await judge(DM, "mcp__tomo-internal__send_message", { target: GROUP, message: "hi" }, { agent, of: [[GROUP]] }))).toBe(true);
    expect(denied(await judge(DM, "mcp__tomo-internal__send_message", { target: GROUP, message: "hi" }, { agent, of: [["dm"]] }))).toBe(false);
  });

  it("follows a change: a call is refused at once, and an idle session is resumed with the new list", async () => {
    const agent = await boot({});
    const { say } = telegramGroup(agent);
    await say();
    const built = () => mockSdk.optionsBySession.filter((o) => o.sessionKey === GROUP);
    expect(built()).toHaveLength(1);
    setPolicies(POLICY);
    expect(denied(await judge(GROUP, "mcp__tomo-internal__task_spawn", { title: "t", brief: "b" }))).toBe(true);
    await say();
    expect(built()).toHaveLength(2);
    expect((built()[1]!.options as { resume?: string }).resume).toBeTruthy();
    await say();
    expect(built()).toHaveLength(2);
  });

  it("is refused to the group's task, whose own reporting tools stay", async () => {
    const agent = await boot({ [GROUP]: { subsessions: true, tomoTools: { deny: ["schedule_create", "task_finish"] } } });
    const spawned = await call(agent, GROUP, [[GROUP]], "task_spawn", { title: "Look", brief: "b" });
    expect(spawned.isError, text(spawned)).toBeFalsy();
    await waitFor(() => expect(mockSdk.promptsBySession.some((p) => p.sessionKey === "task:s1")).toBe(true));
    expect(toolNames(agent, "task:s1")).not.toContain("schedule_create");
    expect(toolNames(agent, "task:s1")).toContain("task_finish");
    expect(denied(await judge("task:s1", "mcp__tomo-internal__schedule_create", { name: "x" }))).toBe(true);
    expect(denied(await judge("task:s1", "mcp__tomo-internal__task_finish", { report: "done" }))).toBe(false);
  });

  it("refuses a name that is not one of Tomo's tools, and refuses it beside preset owner", () => {
    expect(groupPolicyProblems({ tomoTools: { deny: ["send_mesage"] } }).map((p) => p.code)).toEqual(["tomo_tool_name"]);
    expect(groupPolicyProblems({ preset: "owner", tomoTools: { deny: ["send_message"] } }).map((p) => p.code)).toEqual(["owner_alone"]);
    const parsed = parseGroupPolicies({ [GROUP]: { tomoTools: { deny: ["nope"] } } }, {}, PLACES_AS_TYPED);
    expect(parsed.ok).toBe(false);
    expect(parseGroupPolicies({ [GROUP]: { tomoTools: { allow: ["send_message"] } } }, {}, PLACES_AS_TYPED).ok).toBe(false);
  });

  it("names every tool the server can give a session", async () => {
    const agent = await boot({ [GROUP]: { subsessions: true } }, { credentialBroker: { enabled: true } });
    const known: readonly string[] = TOMO_TOOL_NAMES;
    for (const key of [GROUP, DM]) {
      // Not a group's to be denied: the owner's own session alone is given these.
      const ownersOnly = ["ask_owner", "home_check", "project_create", "project_list", "project_read", "settings", "task_move"];
      for (const name of toolNames(agent, key).filter((n) => !ownersOnly.includes(n))) expect(known, `${key} ${name}`).toContain(name);
      if (key === GROUP) for (const name of ownersOnly.slice(1)) expect(toolNames(agent, key)).not.toContain(name);
    }
  });
});

describe("fileWrite: false", () => {
  it("is not offered Write or Edit, refuses them, and leaves the shell only its temp directory", async () => {
    const agent = await boot({ [GROUP]: { fileWrite: false } });
    const { say } = telegramGroup(agent);
    await say();
    expect(optionsOf(GROUP).disallowedTools).toEqual(expect.arrayContaining(["Write", "Edit", "NotebookEdit", "MultiEdit"]));
    for (const tool of ["Write", "Edit", "NotebookEdit"]) {
      const r = await judge(GROUP, tool, { file_path: note(), notebook_path: note(), content: "x", old_string: "a", new_string: "b" });
      expect(reasonOf(r), tool).toContain("cannot write files");
    }
    // Reads stay as the policy allows.
    expect(denied(await judge(GROUP, "Read", { file_path: note() }))).toBe(false);
    const shell = await judge(GROUP, "Bash", { command: "true" });
    expect("command" in shell && shell.command).not.toMatch(WRITES_WORKSPACE);
    expect("command" in shell && shell.command).toMatch(/\(allow file-read\* \(subpath "[^"]*\/workspace"\)\)/);
  });

  it("neither is its task; another group's task still is", async () => {
    const agent = await boot({ [GROUP]: { fileWrite: false, subsessions: true }, [OTHER]: { subsessions: true } });
    for (const [key, task] of [[GROUP, "task:s1"], [OTHER, "task:s2"]] as const) {
      const spawned = await call(agent, key, [[key]], "task_spawn", { title: "Look", brief: "b" });
      expect(spawned.isError, text(spawned)).toBeFalsy();
      await waitFor(() => expect(mockSdk.promptsBySession.some((p) => p.sessionKey === task)).toBe(true));
    }
    expect(optionsOf("task:s1").disallowedTools).toEqual(expect.arrayContaining(["Write", "Edit", "NotebookEdit", "MultiEdit"]));
    expect(optionsOf("task:s2").disallowedTools).not.toContain("Write");
  });

  it("no write is put to the owner (request_permission): the grant would sit beside a setting that says no", async () => {
    const agent = await boot({ [GROUP]: { fileWrite: false }, [OTHER]: {} });
    const assess = (key: string, access: "read" | "write") =>
      agentInternals(agent).sessionAccess.assessPermission(key, key, join(tmpdir(), "x.md"), access).verdict;
    expect(assess(GROUP, "write")).toBe("never");
    expect(assess(GROUP, "read")).not.toBe("never");
    expect(assess(OTHER, "write")).not.toBe("never");
  });

  it("conflicts with a directory to write and with an unsandboxed shell", () => {
    expect(groupPolicyProblems({ fileWrite: false, files: { write: ["/tmp/x"] } }).map((p) => p.code)).toContain("filewrite_write");
    expect(groupPolicyProblems({ preset: "unsandboxed", fileWrite: false }).map((p) => p.code)).toContain("filewrite_unsandboxed");
    expect(groupPolicyProblems({ fileWrite: false })).toEqual([]);
  });
});

describe("preset qa", () => {
  it("has no shell, no file writes, refuses what is outside, and turns off tasks and messages to other chats", async () => {
    const s = policySettings({ preset: "qa" });
    expect([s.shell, s.fileWrite, s.outside, s.subsessions]).toEqual(["off", false, "refuse", false]);
    expect(s.tomoToolsDeny).toEqual([...QA_DENIED_TOMO_TOOLS]);
    expect(groupPolicyProblems({ preset: "qa" })).toEqual([]);
    expect(canonicalPolicy({ preset: "qa" })).toEqual({ preset: "qa" });
    const agent = await boot({ [GROUP]: { preset: "qa" } });
    const { say } = telegramGroup(agent);
    await say();
    const names = toolNames(agent, GROUP);
    for (const name of ["send_message", "task_spawn", "schedule_create", "schedule_remove", "todo_add", "memory_write", "edit_message", "unsend_message", "react_to_message"]) expect(names, name).not.toContain(name);
    expect(denied(await judge(GROUP, "Bash", { command: "true" }))).toBe(true);
    expect(denied(await judge(GROUP, "Write", { file_path: note(), content: "x" }))).toBe(true);
  });
});
