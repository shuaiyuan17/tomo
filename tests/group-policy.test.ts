import { describe, expect, it } from "vitest";
import { limitsOnly, resolveGroupPolicy, taskAccess, type GroupPolicySettings } from "../src/permissions/group-policy.js";

// The translation itself (src/permissions/group-policy.ts). What each result
// means where it is enforced: tests/group-policy-pin.test.ts.

const GROUP = "telegram:-100271";
const entry = (over: Partial<{ extraRead: string[]; extraWrite: string[]; unsandboxed: boolean }> = {}) =>
  ({ groupSandbox: { groups: { [GROUP]: { extraRead: [], extraWrite: [], unsandboxed: false, ...over } } } });
const resolve = (settings: GroupPolicySettings, key = GROUP) => resolveGroupPolicy(key, settings);

const DEFAULT = { files: { everywhere: false, read: [], write: [], deny: [], checked: false }, shell: "sandboxed", localhost: false, outside: "ask", privateMemory: "blocked", mcpServers: [], ownerEquivalent: false, tomoToolsDeny: [], fileWrite: true, memory: { visible: "all", core: true } };
const DEFAULT_CHECKED = { ...DEFAULT, files: { ...DEFAULT.files, checked: true } };
const EXTRAS = { ...DEFAULT, files: { ...DEFAULT.files, read: ["/r"], write: ["~/w"] } };
const UNSANDBOXED = { files: { ...DEFAULT.files, everywhere: true }, shell: "unsandboxed", localhost: true, outside: "ask", privateMemory: "not-loaded", mcpServers: "all", ownerEquivalent: false, tomoToolsDeny: [], fileWrite: true, memory: { visible: "all", core: true } };
const OWNER = { files: { ...DEFAULT.files, everywhere: true }, shell: "unsandboxed", localhost: true, outside: "ask", privateMemory: "open", mcpServers: "all", ownerEquivalent: true, tomoToolsDeny: [], fileWrite: true, memory: { visible: "all", core: true } };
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
    expect(resolve(settings)).toEqual({ groupKey: GROUP, own, barred, tasks: own === OWNER });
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

  describe("sub-sessions (subsessions)", () => {
    const policy = (entry: object): GroupPolicySettings => ({ groupPolicies: { [GROUP]: entry } });
    it("off unless the policy turns them on; the owner's equal has them", () => {
      expect([{}, policy({ preset: "unsandboxed" }), policy({ subsessions: false }), entry({ unsandboxed: true })].map((s) => resolve(s).tasks)).toEqual([false, false, false, false]);
      expect([policy({ subsessions: true }), policy({ preset: "unsandboxed", subsessions: true }), { groupFullAccess: [GROUP] }].map((s) => resolve(s).tasks)).toEqual([true, true, true]);
    });
    it("turn on nothing else, and never for a closed group or a key that is no group's", () => {
      const on = resolve(policy({ subsessions: true }));
      expect([on.own, on.barred]).toEqual([DEFAULT_CHECKED, DEFAULT_CHECKED]);
      expect(resolve(policy({ subsessions: true, closed: true })).tasks).toBe(false);
      // Preset owner gives them only through groupFullAccess, which is read at startup: written in later, it gives nothing yet.
      expect(resolve(policy({ preset: "owner" })).tasks).toBe(false);
      expect(taskAccess(GROUP, policy({ preset: "owner" }))).toEqual(limitsOnly([GROUP], policy({ preset: "owner" })));
      for (const key of ["dm:alex", "task:s1"]) expect(resolve({ groupPolicies: { [key]: { subsessions: true } } }, key).tasks, key).toBe(false);
    });
    it("a group's task gets the group's limits with them on, and the stricter ones without", () => {
      const unsandboxed = policy({ preset: "unsandboxed", subsessions: true });
      // Never more than the group's own: private memory stays out of the prompt and the tools.
      expect(taskAccess(GROUP, unsandboxed)).toEqual({ ...resolve(unsandboxed).barred, mcpServers: [] });
      expect(taskAccess(GROUP, unsandboxed)).toMatchObject({ shell: "unsandboxed", privateMemory: "not-loaded", ownerEquivalent: false });
      const work = policy({ preset: "work", files: { write: ["/w"], deny: ["/w/k"] }, subsessions: true });
      expect(taskAccess(GROUP, work)).toMatchObject({ shell: "sandboxed", privateMemory: "blocked", files: { write: ["/w"], deny: ["/w/k"] } });
      // Switched off (or never on): none of what the group was given.
      for (const s of [policy({ preset: "unsandboxed" }), policy({ preset: "unsandboxed", subsessions: false })]) {
        expect(taskAccess(GROUP, s)).toEqual(limitsOnly([GROUP], s));
        expect(taskAccess(GROUP, s)).toMatchObject({ shell: "sandboxed", privateMemory: "blocked", files: { everywhere: false } });
      }
      expect(taskAccess("dm:alex", unsandboxed)).toEqual(limitsOnly([], unsandboxed));
    });
  });

  it("hands out copies: a caller cannot widen the live config", () => {
    const settings = entry(extras);
    (resolve(settings).barred.files.read as string[]).push("/etc");
    expect(settings.groupSandbox.groups[GROUP].extraRead).toEqual(["/r"]);
  });
});
