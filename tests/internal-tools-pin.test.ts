/**
 * PIN: the tomo-internal tools each kind of caller is offered, in order, as
 * the model reads them: per tool its name, description, input JSON schema,
 * the keys of its record and its extras (alwaysLoad, searchHint, annotations).
 *
 * The expected values are in tests/fixtures/internal-tools-pin.json, recorded
 * with `npx vitest run tests/internal-tools-pin.test.ts -u`. A change to that
 * file is a change to what some caller sees: review it as one.
 *
 * Which tools a session gets is decided when its list is built, from the
 * config and from what the agent has on (sub-sessions, the credential
 * broker): the stub below sets exactly those. What a call may then reach is
 * decided per call and is pinned by the behaviour tests (summon-private-tools,
 * group-policy-pin, group-subsessions, memory-tools-wiring, ...).
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { installAgentTestHooks, mockConfig, ownerIdentity, resetConfig } from "./helpers/agent-harness.js";
import { buildTomoInternalTools, ownerTaskToolCatalog, ownerToolCatalog } from "../src/mcp/internal-server.js";
import type { RuntimeTool } from "../src/runtime/types.js";
import type { GroupPolicyEntry } from "../src/permissions/policy-config.js";

installAgentTestHooks();

const GROUP = "telegram:-100271";

interface Setup {
  owner?: boolean;
  policies?: Record<string, GroupPolicyEntry>;
  /** memory.verify.act, opencode models and acp agents on. */
  everything?: boolean;
  subsessions?: boolean;
  broker?: boolean;
  /** For a task key: its scope is a group's. */
  barred?: boolean;
  taskDenied?: string[];
}

/** Tool ports with only what a tool list is built from; nothing here is called by a handler in this test. */
function stubPorts(setup: Setup): never {
  resetConfig({
    identities: setup.owner === false ? [] : [ownerIdentity("alex", { telegram: "12345" })],
    groupPolicies: structuredClone(setup.policies ?? {}),
    groupFullAccess: Object.keys(setup.policies ?? {}).filter((k) => setup.policies![k]!.preset === "owner"),
    ...(setup.everything ? {
      memory: { storeGuard: "enforce", verify: { act: true } },
      runtimes: { opencode: { enabled: true, models: ["openai/gpt-test"] } },
    } : {}),
  } as Partial<typeof mockConfig>);
  Object.assign(mockConfig, { acp: setup.everything ? { enabled: true, agents: { codex: { label: "Codex" } }, roots: [] } : { enabled: false, agents: {}, roots: [] } });
  return {
    subsessions: setup.subsessions === false ? undefined : { available: () => true, parentKeyOf: () => undefined },
    credentialBroker: setup.broker ? {} : undefined,
    permissionBroker: {},
    access: { isPrivateMemoryBarred: () => setup.barred === true, taskToolsDenied: () => setup.taskDenied ?? [] },
  } as never;
}

function describeTool(tool: RuntimeTool): unknown {
  return {
    name: tool.name,
    keys: Object.keys(tool),
    description: tool.description,
    alwaysLoad: tool.alwaysLoad ?? "[unset]",
    searchHint: tool.searchHint ?? "[unset]",
    annotations: tool.annotations ?? "[unset]",
    inputSchema: z.toJSONSchema(z.object(tool.inputSchema), { io: "input", unrepresentable: "any" }),
  };
}

/**
 * Each case as the list of its tools' ids, and each distinct definition once
 * under its id: the tool's name, with ` #2`, ` #3` for a tool whose text
 * differs between callers (send_message's owner hint, memory_write's for a
 * task, task_spawn's models).
 */
function record(cases: Record<string, RuntimeTool[]>): { cases: Record<string, string[]>; tools: Record<string, unknown> } {
  const tools: Record<string, unknown> = {};
  const idOf = new Map<string, string>();
  const variants = new Map<string, number>();
  const out: Record<string, string[]> = {};
  for (const [label, list] of Object.entries(cases)) {
    out[label] = list.map((tool) => {
      const definition = describeTool(tool);
      const text = JSON.stringify(definition);
      let id = idOf.get(text);
      if (!id) {
        const n = (variants.get(tool.name) ?? 0) + 1;
        variants.set(tool.name, n);
        id = n === 1 ? tool.name : `${tool.name} #${n}`;
        idOf.set(text, id);
        tools[id] = definition;
      }
      return id;
    });
  }
  return { cases: out, tools };
}

const CASES: Array<[string, string, Setup]> = [
  ["the owner's DM, everything on", "dm:alex", { everything: true, broker: true }],
  ["the owner's DM, sub-sessions and the broker off", "dm:alex", { subsessions: false }],
  ["a DM that is not the owner's", "dm:bob", { broker: true }],
  ["a DM with no owner configured", "dm:alex", { owner: false }],
  ["a group with no policy", GROUP, { everything: true, broker: true }],
  ["a group with subsessions on", GROUP, { everything: true, policies: { [GROUP]: { subsessions: true } } }],
  ["a groupFullAccess group", GROUP, { everything: true, broker: true, policies: { [GROUP]: { preset: "owner" } } }],
  ["a group whose policy denies tools", GROUP, { policies: { [GROUP]: { preset: "qa" } } }],
  ["the owner's task", "task:s1", { everything: true, broker: true }],
  ["a group-scoped task", "task:s2", { barred: true }],
  ["a task with tools denied", "task:s3", { taskDenied: ["schedule_create", "memory_write"] }],
];

describe("tomo-internal tools per caller", () => {
  it("are those recorded, word for word", async () => {
    const lists: Record<string, RuntimeTool[]> = {};
    for (const [label, key, setup] of CASES) lists[`${label} (${key})`] = buildTomoInternalTools(stubPorts(setup), key);
    lists["the owner's task catalog (ownerTaskToolCatalog)"] = ownerTaskToolCatalog(stubPorts({ everything: true }));
    // The owner's tools first, then the task tools they do not already name: a shared name keeps the owner's definition.
    lists["the owner's tools and the task tools, each name once (ownerToolCatalog)"] = ownerToolCatalog(stubPorts({ everything: true, broker: true }), "dm:alex");
    await expect(`${JSON.stringify(record(lists), null, 2)}\n`).toMatchFileSnapshot("./fixtures/internal-tools-pin.json");
  });
});
