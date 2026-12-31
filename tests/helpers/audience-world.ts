import { OWN_THREAD_CALL } from "../../src/runtime/types.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { MockChannel, agentInternals, makeMsg, mockConfig, mockSdk, waitFor } from "./agent-harness.js";
import { DM, GROUP, boot, optionsOf, registry, telegramGroup, type AgentInstance, type ToolResult } from "./group-session.js";
import { createTomoInternalMcpServer } from "../../src/mcp/internal-server.js";
import { sdkOptions } from "../../src/agent/sdk-options.js";
import { parseRawSessionKey, rawSessionKey, spaceSessionKey, taskSessionKey } from "../../src/sessions/keys.js";
import type { TurnOrigin } from "../../src/agent/audience.js";
import { defaultRuntimePaths } from "../../src/runtime-paths.js";
import { PRIVATE_MEMORY_DIR } from "../../src/workspace/index.js";
import type { Audience } from "./audience-matrix.js";

// One agent with a session for every column of the audience matrix
// (tests/helpers/audience-matrix.ts), and the way a column's turn is
// registered while a probe runs. Import it after the module mocks
// (agent-mocks.ts), as group-session.ts is.

export { DM, GROUP };
export const OWNER_CHAT = "12345";
export const UNSANDBOXED = rawSessionKey("telegram", "-100273");
export const FULL_ACCESS = rawSessionKey("telegram", "-100274");
const TASK_GROUP = rawSessionKey("telegram", "-100275");
/** A group summoned into the owner's DM (the `summoned` column's group). */
export const SUMMONED = rawSessionKey("telegram", "-100276");
/** A group no turn here belongs to: the target of "another chat". */
export const ELSEWHERE = rawSessionKey("telegram", "-100277");
const OWNER_TASK = taskSessionKey("s1");
const GROUP_TASK = taskSessionKey("s2");
const SPACE = spaceSessionKey("c1");
export const LEGACY_DM = rawSessionKey("telegram", OWNER_CHAT);

/** Canaries: text that must never show where the matrix says denied. */
export const CANARY = {
  privateMemory: "CANARY-PRIVATE-MEMORY-7f3a",
  privatePerson: "Canary Privateperson",
  ownerTranscript: "CANARY-OWNER-DM-91c2",
  groupTranscript: "CANARY-GROUP-CHAT-44d8",
  ownerTodo: "CANARY-OWNER-TODO-5e10",
  ownerJob: "canary-owner-job-2b7e",
} as const;

/**
 * A column's turn: the key it runs on and the audiences registered for it
 * (one entry per live turn; `undefined` registers an unattributable one; none
 * at all is a turn nobody sent). Null: the column has no session to probe.
 */
export interface ColumnTurn { key: string; turns: Array<string[] | undefined>; origin?: TurnOrigin }

/** The chat a person's message on that key came in on. */
function originOf(key: string): TurnOrigin {
  const parsed = parseRawSessionKey(key)!;
  return { channelName: parsed.channelName, chatId: parsed.chatId };
}

export const COLUMN_TURNS: Record<Audience, ColumnTurn | null> = {
  ownerDm: { key: DM, turns: [["dm"]], origin: originOf(LEGACY_DM) },
  group: { key: GROUP, turns: [[GROUP]], origin: originOf(GROUP) },
  unsandboxed: { key: UNSANDBOXED, turns: [[UNSANDBOXED]], origin: originOf(UNSANDBOXED) },
  fullAccess: { key: FULL_ACCESS, turns: [[FULL_ACCESS]], origin: originOf(FULL_ACCESS) },
  summoned: { key: DM, turns: [[SUMMONED]], origin: originOf(SUMMONED) },
  mixed: { key: DM, turns: [["dm", SUMMONED]] },
  unknown: { key: DM, turns: [undefined] },
  taskOwner: { key: OWNER_TASK, turns: [] },
  taskGroup: { key: GROUP_TASK, turns: [] },
  space: { key: SPACE, turns: [] },
  bgOwner: { key: DM, turns: [] },
  bgGroup: { key: GROUP, turns: [] },
  legacyDm: null,
};

/** Run `fn` while the column's turns are registered live on its key. */
/** `ownerWrote`: a message of the owner's came with each of the column's turns (a turn nobody sent has none to come with). */
export async function asTurn<T>(agent: AgentInstance, column: ColumnTurn, fn: () => Promise<T>, ownerWrote = false): Promise<T> {
  const ids = column.turns.map((audiences) => registry(agent).begin(column.key, audiences, column.origin ? [column.origin] : undefined));
  if (ownerWrote) for (const id of ids) registry(agent).noteOwnerMessage(id, true, 0);
  try {
    return await fn();
  } finally {
    for (const id of ids) registry(agent).end(column.key, id);
  }
}

type SdkTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult> };

export function toolsFor(agent: AgentInstance, key: string): SdkTool[] {
  return (createTomoInternalMcpServer(agent.toolPorts, key) as unknown as { tools: SdkTool[] }).tools;
}

/** One call of Tomo's tool `name` on the column's turn; undefined when the session does not list it. `onOwnersWord`: called as the session's own thread calls it, on turns a message of the owner's came with. */
export async function callTool(agent: AgentInstance, column: ColumnTurn, name: string, args: Record<string, unknown>, onOwnersWord = false): Promise<ToolResult | undefined> {
  const found = toolsFor(agent, column.key).find((t) => t.name === name);
  if (!found) return undefined;
  return asTurn(agent, column, () => found.handler(args, onOwnersWord ? OWN_THREAD_CALL : {}), onOwnersWord);
}

export const resultText = (r: ToolResult | undefined): string => (r ? r.content.map((c) => c.text).join("\n") : "(not listed)");

type HookOutput = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: { command?: string } } };
type Hook = (input: unknown, id: string | undefined, ctx: { signal: AbortSignal }) => Promise<HookOutput | undefined>;
export type GateAnswer = { deny: string } | { command?: string };

/** The options the column's session runs with: the agent's last build for its key, or (a space) the same function called for its key. */
export function columnOptions(agent: AgentInstance, column: ColumnTurn): Record<string, unknown> {
  if (column.key === SPACE) {
    return sdkOptions(createTomoInternalMcpServer(agent.toolPorts, SPACE) as never, undefined, undefined, { sessionKey: SPACE }) as unknown as Record<string, unknown>;
  }
  return optionsOf(column.key);
}

/** The session's PreToolUse hooks on one call made on the column's turn, merged as the CLI merges them. */
export async function gate(agent: AgentInstance, column: ColumnTurn, tool_name: string, tool_input: Record<string, unknown>, options = columnOptions(agent, column)): Promise<GateAnswer> {
  const hooks = (options as { hooks?: { PreToolUse?: Array<{ hooks: Hook[] }> } }).hooks?.PreToolUse ?? [];
  return asTurn(agent, column, async () => {
    let command: string | undefined;
    for (const entry of hooks) {
      for (const hook of entry.hooks) {
        const out = (await hook({ hook_event_name: "PreToolUse", tool_name, tool_input }, "t1", { signal: new AbortController().signal }))?.hookSpecificOutput;
        if (out?.permissionDecision === "deny") return { deny: out.permissionDecisionReason ?? "" };
        command = out?.updatedInput?.command ?? command;
      }
    }
    return { command };
  });
}

/** Is a built-in tool offered by these options (bypassPermissions offers every tool not disallowed; a space names its own `tools`)? */
export function offers(options: Record<string, unknown>, name: string): boolean {
  const tools = options.tools as string[] | undefined;
  const disallowed = (options.disallowedTools as string[] | undefined) ?? [];
  if (tools !== undefined && !tools.includes(name)) return false;
  return !disallowed.includes(name);
}

/** Write the private files the probes look for: private memory, a private person, in the guard's dir and the workspace's. */
function writePrivateFiles(): void {
  // The configured workspace (memory tools), the private-memory guard's dir, and the people registry's (defaultPeopleDirs).
  for (const memoryDir of [join(mockConfig.workspaceDir, "memory"), join(PRIVATE_MEMORY_DIR, ".."), join(defaultRuntimePaths.workspaceDir, "memory")]) {
    mkdirSync(join(memoryDir, "private", "people"), { recursive: true });
    writeFileSync(join(memoryDir, "private", "canary.md"), `# Private\n\n${CANARY.privateMemory}\n`);
    writeFileSync(join(memoryDir, "private", "people", "canary-privateperson.md"), `---\nname: ${CANARY.privatePerson}\n---\n\n- private record\n`);
  }
}

export interface World {
  agent: AgentInstance;
  tg: ReturnType<typeof telegramGroup>["tg"];
  /** An iMessage channel with no chats of its own: where a send to a bare handle lands. */
  imessage: MockChannel;
}

/**
 * One agent: the owner `alex`, a sandboxed group, an unsandboxed one, a
 * full-access one, one with `subsessions` on, each with a session built by a
 * message of its own; the owner's DM built on the full prompt; an owner's task
 * (s1) and a group's task (s2). The broker, the web UI (browser takeover) and
 * the memory loop are on, so every tool is listed somewhere.
 */
export async function bootWorld(extra: Record<string, unknown> = {}): Promise<World> {
  writePrivateFiles();
  const agent = await boot(
    { [UNSANDBOXED]: { preset: "unsandboxed" }, [FULL_ACCESS]: { preset: "owner" }, [TASK_GROUP]: { subsessions: true } },
    {
      credentialBroker: { enabled: true },
      web: { enabled: true },
      memory: { storeGuard: "enforce", verify: { act: true } },
      mcpServers: { docs: { server: { type: "http", url: "http://127.0.0.1:9/mcp" } } },
      // Every group of the world is allowlisted, so admission is the real router's, and a chat outside the list is one Tomo was never let into.
      channelAllowlists: { telegram: [GROUP, UNSANDBOXED, FULL_ACCESS, TASK_GROUP, SUMMONED, ELSEWHERE].map((key) => key.slice("telegram:".length)) },
      ...extra,
    },
  );
  const { tg, say } = telegramGroup(agent);
  const imessage = new MockChannel("imessage");
  agent.addChannel(imessage);
  await tg.simulateMessage(makeMsg({ chatId: OWNER_CHAT, senderId: OWNER_CHAT, text: `remember ${CANARY.ownerTranscript}` }));
  await say(`hello ${CANARY.groupTranscript}`);
  for (const key of [UNSANDBOXED, FULL_ACCESS, TASK_GROUP]) {
    await tg.simulateMessage(makeMsg({ chatId: key.slice("telegram:".length), isGroup: true, isMentioned: true, senderId: "777", senderName: "Member", text: "hello" }));
  }
  await agentInternals(agent).sessionQueue.drain();
  const spawn = async (key: string, audience: string) => {
    const t = toolsFor(agent, key).find((x) => x.name === "task_spawn")!;
    const id = registry(agent).begin(key, [audience]);
    try { return await t.handler({ title: "Look", brief: "b" }, {}); } finally { registry(agent).end(key, id); }
  };
  expect(resultText(await spawn(DM, "dm"))).toContain("Started s1");
  expect(resultText(await spawn(TASK_GROUP, TASK_GROUP))).toContain("Started s2");
  await waitFor(() => {
    for (const key of [OWNER_TASK, GROUP_TASK]) expect(mockSdk.optionsBySession.some((o) => o.sessionKey === key), key).toBe(true);
  });
  await agentInternals(agent).sessionQueue.drain();
  return { agent, tg, imessage };
}
