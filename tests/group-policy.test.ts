import { describe, expect, it } from "vitest";
import { limitsOnly, resolveGroupPolicy, type GroupPolicySettings } from "../src/permissions/group-policy.js";

// The translation itself (src/permissions/group-policy.ts). What each result
// means where it is enforced: tests/group-policy-pin.test.ts.

const GROUP = "telegram:-100271";
const entry = (over: Partial<{ extraRead: string[]; extraWrite: string[]; unsandboxed: boolean }> = {}) =>
  ({ groupSandbox: { groups: { [GROUP]: { extraRead: [], extraWrite: [], unsandboxed: false, ...over } } } });
const resolve = (settings: GroupPolicySettings, key = GROUP) => resolveGroupPolicy(key, settings);

const DEFAULT = { files: { everywhere: false, read: [], write: [], deny: [], checked: false }, shell: "sandboxed", localhost: false, outside: "ask", privateMemory: "blocked", mcpServers: [], ownerEquivalent: false };
const EXTRAS = { ...DEFAULT, files: { ...DEFAULT.files, read: ["/r"], write: ["~/w"] } };
const UNSANDBOXED = { files: { ...DEFAULT.files, everywhere: true }, shell: "unsandboxed", localhost: true, outside: "ask", privateMemory: "not-loaded", mcpServers: "all", ownerEquivalent: false };
const OWNER = { files: { ...DEFAULT.files, everywhere: true }, shell: "unsandboxed", localhost: true, outside: "ask", privateMemory: "open", mcpServers: "all", ownerEquivalent: true };
const extras = { extraRead: ["/r"], extraWrite: ["~/w"] };

describe("resolveGroupPolicy", () => {
  it.each<[string, GroupPolicySettings, object, object]>([
    ["no setting at all", {}, DEFAULT, DEFAULT],
    ["extra directories", entry(extras), EXTRAS, EXTRAS],
    ["unsandboxed", entry({ unsandboxed: true }), UNSANDBOXED, UNSANDBOXED],
    ["the older allowlist", { groupShellAllowlist: [GROUP] }, UNSANDBOXED, UNSANDBOXED],
    ["the allowlist and an entry: the entry wins", { groupShellAllowlist: [GROUP], ...entry(extras) }, EXTRAS, EXTRAS],
    ["full access", { groupFullAccess: [GROUP] }, OWNER, DEFAULT],
    ["full access and extra directories", { groupFullAccess: [GROUP], ...entry(extras) }, OWNER, EXTRAS],
    ["full access and the allowlist", { groupFullAccess: [GROUP], groupShellAllowlist: [GROUP] }, OWNER, UNSANDBOXED],
  ])("%s", (_name, settings, own, barred) => {
    expect(resolve(settings)).toEqual({ groupKey: GROUP, own, barred });
    // Plain data: what a UI would be sent is the whole of it.
    expect(JSON.parse(JSON.stringify(resolve(settings)))).toEqual(resolve(settings));
  });

  it("a setting of another group says nothing about this one", () => {
    const settings = { ...entry({ unsandboxed: true }), groupShellAllowlist: [GROUP], groupFullAccess: [GROUP] };
    expect(resolve(settings, "telegram:-100272")).toMatchObject({ own: DEFAULT, barred: DEFAULT });
  });

  it("only a group key can be the owner's equal", () => {
    for (const key of ["dm:alex", "task:s1", "mixed"]) expect(resolve({ groupFullAccess: [key] }, key).own, key).toEqual(DEFAULT);
  });

  it("an MCP server is shared when every group of a turn has it; with no group to ask there is none", () => {
    const groupPolicies = { a: { mcpServers: ["x", "y"] }, b: { mcpServers: ["y"] }, c: { preset: "unsandboxed" as const } };
    const shared = (...keys: string[]) => limitsOnly(keys, { groupPolicies }).mcpServers;
    expect([shared("a", "b"), shared("a", "c"), shared("c"), shared("a", "d"), shared()]).toEqual([["y"], ["x", "y"], "all", [], []]);
  });

  it("hands out copies: a caller cannot widen the live config", () => {
    const settings = entry(extras);
    (resolve(settings).barred.files.read as string[]).push("/etc");
    expect(settings.groupSandbox.groups[GROUP].extraRead).toEqual(["/r"]);
  });
});
