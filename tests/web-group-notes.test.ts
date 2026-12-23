import { describe, expect, it } from "vitest";
import type { GroupPolicyEntry, PolicyProblem, PolicySettingName } from "../src/permissions/policy-config.js";
import { notesFor } from "../web/src/groups/draft.js";

/** What each kind of problem says at which row, and what its way out writes, for every code the page knows. */

const problem = (code: string, settings: PolicySettingName[], rest: Partial<PolicyProblem> = {}): PolicyProblem =>
  ({ code, settings: settings as PolicyProblem["settings"], message: "", ...rest });

/** A note as data: the fix applied to `entry` stands for the fix. */
const said = (p: PolicyProblem, entry: GroupPolicyEntry) => notesFor(p, entry).map((n) => ({
  row: n.row, ...(n.item !== undefined ? { item: n.item } : {}), kind: n.kind, ...(n.other !== undefined ? { other: n.other } : {}),
  ...(n.fix ? { fix: n.fix.kind, gives: n.fix.apply(entry) } : {}),
}));

describe("notesFor", () => {
  it("localhost beside readable private memory: at both, off or not loaded", () => {
    const entry: GroupPolicyEntry = { localhost: true, shell: "off" };
    expect(said(problem("blocked_localhost", ["localhost", "privateMemory"]), entry)).toEqual([
      { row: "localhost", kind: "localhostMemory", fix: "turnOff", gives: { shell: "off" } },
      { row: "memory", kind: "memoryLocalhost", fix: "notLoaded", gives: { localhost: true, shell: "off", privateMemory: "not-loaded" } }]);
  });

  it("localhost without commands: commands back on, or localhost off", () => {
    const entry: GroupPolicyEntry = { localhost: true, shell: "off" };
    expect(said(problem("localhost_needs_shell", ["localhost", "shell"]), entry)).toEqual([
      { row: "commands", kind: "commandsLocalhost", fix: "turnOn", gives: { localhost: true } },
      { row: "localhost", kind: "localhostCommands", fix: "turnOff", gives: { shell: "off" } }]);
  });

  it("localhost beside blocked folders: off, or the blocked list emptied", () => {
    const entry: GroupPolicyEntry = { localhost: true, files: { deny: ["~/a"], read: ["~/b"] } };
    expect(said(problem("localhost_deny", ["localhost", "files.deny"]), entry)).toEqual([
      { row: "localhost", kind: "localhostBlocked", fix: "turnOff", gives: { files: { deny: ["~/a"], read: ["~/b"] } } },
      { row: "blocked", kind: "blockedLocalhost", fix: "unblock", gives: { localhost: true, files: { read: ["~/b"] } } }]);
  });

  it("a blocked folder over listed ones: each folder inside it, then the blocked one naming the daemon's other", () => {
    const entry: GroupPolicyEntry = { files: { write: ["~/a/w"], read: ["~/a/r", "~/elsewhere", "/spelt/other"], deny: ["~/a", "~/z"] } };
    expect(said(problem("deny_swallows", ["files.deny", "files.read"], { path: "~/a", other: "/spelt/other" }), entry)).toEqual([
      { row: "folders", item: "~/a/w", kind: "folderBlocked", other: "~/a", fix: "remove", gives: { files: { read: ["~/a/r", "~/elsewhere", "/spelt/other"], deny: ["~/a", "~/z"] } } },
      { row: "folders", item: "~/a/r", kind: "folderBlocked", other: "~/a", fix: "remove", gives: { files: { write: ["~/a/w"], read: ["~/elsewhere", "/spelt/other"], deny: ["~/a", "~/z"] } } },
      { row: "folders", item: "/spelt/other", kind: "folderBlocked", other: "~/a", fix: "remove", gives: { files: { write: ["~/a/w"], read: ["~/a/r", "~/elsewhere"], deny: ["~/a", "~/z"] } } },
      { row: "blocked", item: "~/a", kind: "blockedFolder", other: "/spelt/other", fix: "remove", gives: { files: { write: ["~/a/w"], read: ["~/a/r", "~/elsewhere", "/spelt/other"], deny: ["~/z"] } } }]);
  });

  it("a blocked folder with no other named: the first folder inside it, else nothing", () => {
    const entry: GroupPolicyEntry = { files: { read: ["~/a/r"], deny: ["~/a"] } };
    expect(said(problem("deny_swallows", ["files.deny", "files.read"], { path: "~/a" }), entry).at(-1)).toMatchObject({ row: "blocked", other: "~/a/r" });
    expect(said(problem("deny_swallows", ["files.deny", "files.read"], { path: "~/q" }), { files: { deny: ["~/q"] } }))
      .toEqual([{ row: "blocked", item: "~/q", kind: "blockedFolder", other: "", fix: "remove", gives: {} }]);
  });

  it("a budget or a model that is wrong: removed", () => {
    const entry: GroupPolicyEntry = { budget: { dailyUsd: 0 }, model: "nope", shell: "off" };
    expect(said(problem("budget_amount", ["budget"]), entry)).toEqual([{ row: "budget", kind: "budgetAmount", fix: "remove", gives: { model: "nope", shell: "off" } }]);
    expect(said(problem("model_unknown", ["model"]), entry)).toEqual([{ row: "model", kind: "modelUnknown", fix: "remove", gives: { budget: { dailyUsd: 0 }, shell: "off" } }]);
  });

  it("a tool name that is no tool: one note for each name the message quotes", () => {
    const entry: GroupPolicyEntry = { tomoTools: { deny: ["bogus", "send_message", "other"] } };
    expect(said(problem("tomo_tool_name", ["tomoTools"], { message: 'tomoTools.deny: "bogus" is not' }), entry)).toEqual([
      { row: "tools", item: "bogus", kind: "toolName", fix: "remove", gives: { tomoTools: { deny: ["send_message", "other"] } } }]);
    expect(said(problem("tomo_tool_name", ["tomoTools"], { message: "nothing quoted" }), {})).toEqual([]);
  });

  it("a shared memory folder misspelt or closed: removed from the chosen ones", () => {
    const entry: GroupPolicyEntry = { memory: { visible: ["bad/", "work"], core: false } };
    expect(said(problem("memory_folder", ["memory"], { path: "bad/" }), entry)).toEqual([
      { row: "shared", item: "bad/", kind: "sharedForm", fix: "remove", gives: { memory: { visible: ["work"], core: false } } }]);
    expect(said(problem("memory_closed", ["memory"], { path: "work" }), { memory: { visible: ["work"] } })).toEqual([
      { row: "shared", item: "work", kind: "sharedClosed", fix: "remove", gives: { memory: { visible: [] } } }]);
    expect(said(problem("memory_closed", ["memory"]), {})).toEqual([{ row: "shared", item: "", kind: "sharedClosed", fix: "remove", gives: { memory: { visible: [] } } }]);
  });

  it("file writes off beside folders to write in: each folder read only, or writes on", () => {
    const entry: GroupPolicyEntry = { files: { write: ["~/w", "~/v"] }, fileWrite: false };
    expect(said(problem("filewrite_write", ["fileWrite", "files.write"]), entry)).toEqual([
      { row: "folders", item: "~/w", kind: "folderNoWrite", fix: "readOnly", gives: { files: { read: ["~/w"], write: ["~/v"] }, fileWrite: false } },
      { row: "folders", item: "~/v", kind: "folderNoWrite", fix: "readOnly", gives: { files: { read: ["~/v"], write: ["~/w"] }, fileWrite: false } },
      { row: "writing", kind: "noWriteFolder", fix: "turnOn", gives: { files: { write: ["~/w", "~/v"] } } }]);
  });

  it("localhost beside chosen memory: off, or all of memory", () => {
    const entry: GroupPolicyEntry = { localhost: true, memory: { visible: ["a"] } };
    expect(said(problem("memory_localhost", ["localhost", "memory"]), entry)).toEqual([
      { row: "localhost", kind: "localhostShared", fix: "turnOff", gives: { memory: { visible: ["a"] } } },
      { row: "shared", kind: "sharedLocalhost", fix: "allMemory", gives: { localhost: true } }]);
  });

  it("an MCP server misnamed or built in: one note for each name the message quotes", () => {
    const entry: GroupPolicyEntry = { mcpServers: ["*", "tomo-internal", "gh"] };
    expect(said(problem("mcp_name", ["mcpServers"], { message: 'mcpServers: "*" is' }), entry)).toEqual([
      { row: "servers", item: "*", kind: "serverName", fix: "remove", gives: { mcpServers: ["tomo-internal", "gh"] } }]);
    expect(said(problem("mcp_built_in", ["mcpServers"], { message: 'mcpServers: "tomo-internal" is' }), { mcpServers: ["tomo-internal"] })).toEqual([
      { row: "servers", item: "tomo-internal", kind: "serverBuiltIn", fix: "remove", gives: {} }]);
    expect(said(problem("mcp_name", ["mcpServers"], { message: '"x"' }), {})).toEqual([]);
  });

  it("a folder's path: at the folders, removed, or read only where only writing is wrong", () => {
    const entry: GroupPolicyEntry = { files: { write: ["~/w"], read: ["~/r"] } };
    expect(said(problem("path_unresolved", ["files.read"], { path: "~/r" }), entry)).toEqual([
      { row: "folders", item: "~/r", kind: "pathMissing", fix: "remove", gives: { files: { write: ["~/w"] } } }]);
    expect(said(problem("path_read_only", ["files.write"], { path: "~/w" }), entry)).toEqual([
      { row: "folders", item: "~/w", kind: "pathReadOnly", fix: "readOnly", gives: { files: { read: ["~/r", "~/w"] } } }]);
    expect(said(problem("write_runs_later", ["files.write"], { path: "~/w" }), entry)).toEqual([
      { row: "folders", item: "~/w", kind: "pathRunsLater", fix: "readOnly", gives: { files: { read: ["~/r", "~/w"] } } }]);
    for (const [code, kind] of [["path_form", "pathForm"], ["path_home", "pathHome"], ["path_tomo", "pathTomo"], ["path_closed", "pathClosed"]] as const)
      expect(said(problem(code, ["files.read"], { path: "~/r" }), entry).map((n) => [n.kind, n.fix])).toEqual([[kind, "remove"]]);
  });

  it("a blocked folder's path: at the blocked row, removed from that list", () => {
    const entry: GroupPolicyEntry = { files: { deny: ["~/d", "~/e"], read: ["~/d"] } };
    for (const [code, kind] of [["deny_through_link", "denyLink"], ["deny_memory", "denyMemory"], ["deny_loaded", "denyLoaded"], ["path_home", "pathHome"]] as const)
      expect(said(problem(code, ["files.deny"], { path: "~/d" }), entry)).toEqual([
        { row: "blocked", item: "~/d", kind, fix: "remove", gives: { files: { deny: ["~/e"], read: ["~/d"] } } }]);
    expect(said(problem("path_read_only", ["files.deny"], { path: "~/d" }), entry)).toEqual([
      { row: "blocked", item: "~/d", kind: "pathReadOnly", fix: "readOnly", gives: { files: { deny: ["~/d", "~/e"], read: ["~/d"] } } }]);
  });

  it("a path code without a path, or a code the page does not know: a mix, settled by picking a level", () => {
    expect(said(problem("path_form", ["files.read"]), {})).toEqual([{ row: "level", kind: "mix" }]);
    expect(said(problem("owner_alone", ["preset", "shell"]), { preset: "owner", shell: "off" })).toEqual([{ row: "level", kind: "mix" }]);
  });
});
