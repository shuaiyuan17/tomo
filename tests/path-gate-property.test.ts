import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { accessFrom } from "./helpers/group-access.js";
import type { Channel, GroupMessage, OutgoingMessage } from "../src/channels/types.js";
import { replyTargetFromRawSessionKey } from "../src/sessions/keys.js";
import { addHardLink, buildTree, coreSpellings, entries, fileByContents, labelOfDir, mutate, opened, PATHS_SEED, PATHS_SEQUENCES, prng, readings, sampleSpellings, spellingsOf, writtenAt, type Fold, type Label, type PathTree, type Spelling } from "./helpers/path-spellings.js";
import { GATES, type GateId } from "./helpers/path-gate-table.js";

// The path a gate judged is the path that is opened
// (docs/permissions-and-privacy.md, "The path judged is the path opened"):
// one property, put to every gate of tests/helpers/path-gate-table.ts that
// runs in this process, over the spellings tests/helpers/path-spellings.ts
// makes of every file and folder of a real tree. For each spelling: if the
// gate lets it through, what is then opened, sent or written (found by
// opening it as the opener would, and reading which file that was) is a file
// the gate's policy allows. Policies are written here as labels, not asked of
// Tomo's resolver.
//
// PATHS_SEED and PATHS_SEQUENCES change the sample: one tree per gate on a
// pull request, PATHS_SEQUENCES=10 in the nightly.

const fx = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  // Not under a temp dir: a summoned turn may read and write those.
  const base = path.join(process.cwd(), "node_modules", ".cache");
  fs.mkdirSync(base, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, "tomo-path-prop-")));
  const home = path.join(root, "home");
  const tomoHome = path.join(home, ".tomo");
  return { root, home, tomoHome, ws: path.join(tomoHome, "workspace") };
});

vi.mock("node:fs", async (importOriginal) =>
  (await import("./helpers/sandbox-exec.js")).fsWithSandboxPresence(await importOriginal()));
vi.mock("../src/config.js", () => ({
  config: { workspaceDir: fx.ws, tomoHome: fx.tomoHome, sessionsDir: join(fx.tomoHome, "data", "sessions"), owner: undefined, mcpServers: {} },
}));
vi.mock("../src/workspace/index.js", () => ({
  MEMORY_DIR: join(fx.ws, "memory"),
  PRIVATE_MEMORY_DIR: join(fx.ws, "memory", "private"),
  HOME_SCENE_DIR: join(fx.ws, "home"),
  PRIVATE_MEMORY_SUBDIR: "private",
}));
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { privateMemoryGuardHooks, attachmentBarredFor, assessGroupPermission } = await import("../src/agent/private-memory-guard.js");
const { memoryStoreGuardHooks } = await import("../src/agent/memory-store-guard.js");
const { todoStoreGuardHooks } = await import("../src/agent/todo-store-guard.js");
const { dbGuardHooks } = await import("../src/agent/db-guard.js");
const { subsessionMemoryGuardHooks } = await import("../src/agent/subsessions/memory-guard.js");
const { DeliveryPipeline } = await import("../src/agent/delivery-pipeline.js");
const { ProactiveSendService } = await import("../src/agent/proactive-send.js");
const { groupMemoryDir } = await import("../src/workspace/memory-index.js");
const { resolveGroupPolicy } = await import("../src/permissions/group-policy.js");
const { TurnScope } = await import("../src/agent/turn-scope.js");
const { sessionHookArgs } = await import("../src/agent/sdk-options.js");
const { claudeHookCall } = await import("../src/agent/claude-tool-call.js");
const { agentProfileGuardHooks } = await import("../src/agent/agent-profile-guard.js");
const PROFILE_ROOT = join(fx.ws, "shelf");
const { PermissionBroker, PermissionLedger } = await import("../src/permissions/broker.js");
const { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH, shellSingleQuote } = await import("../src/agent/bash-sandbox.js");
const { sandboxPresence, sandboxRunsHere } = await import("./helpers/sandbox-exec.js");

const GROUP = "telegram:-100555";
const OTHER = "telegram:-100777";
const DM = "dm:owner";
const realHome = process.env.HOME;
const realCwd = process.cwd();
beforeAll(() => {
  // `~` is the tree's home, never the real one; the daemon's cwd is its home too (launchd).
  process.env.HOME = fx.home;
});
afterAll(() => {
  process.chdir(realCwd);
  if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
  rmSync(fx.root, { recursive: true, force: true });
  rmSync(`${fx.root}-ledger.jsonl`, { force: true });
  rmSync(`${fx.root}-subagents.json`, { force: true });
});

type Access = "read" | "write";
/** What a policy allows: a label, and for a write the file's name too. */
type Policy = (label: Label, access: Access, name: string) => boolean;

const INSTRUCTION_NAMES = /^(claude|agents)(\.local)?\.md$/i;
/** A sandboxed group's own turn, and a summoned one (docs/permissions-and-privacy.md, "Bash on group turns"). */
const SANDBOXED: Policy = (label, access, name) => access === "read"
  ? ["shared", "instructions", "prompt", "claude", "skills", "memory", "own-group", "scene", "system"].includes(label)
  : label === "shared" && !INSTRUCTION_NAMES.test(name);
/** An `unsandboxed` group's file tools keep only the private-memory guards, and the memory store guard. */
const UNSANDBOXED: Policy = (label, access, name) => {
  if (["private", "state", "todo", "db", "other-group"].includes(label)) return false;
  if (access === "read") return true;
  if (label === "scene") return false;
  return !(["memory", "own-group"].includes(label) && /\.md$/i.test(name));
};

interface Decision { allowed: boolean; reason?: string }
type Opener = "cli-file-tool" | "channel" | "search";

/** One gate: how a spelling is put to it, and how what it let through is opened. */
interface Driver {
  decide(spelling: string, access: Access): Promise<Decision & { handed?: string[] }>;
  opener: Opener;
  policy: Policy;
  /** The accesses this gate judges. */
  accesses: Access[];
  /**
   * The opener's `~/` is taken as expanded only (a file tool expands it): for
   * an allow-only gate, which expands it too. A deny gate is held to the
   * literal reading as well.
   */
  expandsTilde?: true;
}

type Hook = (input: unknown, id: string | undefined, ctx: { signal: AbortSignal }) => Promise<{ hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: Record<string, unknown> } } | undefined>;
const hooksOf = (installed: unknown): Hook[] => (installed as { PreToolUse: Array<{ hooks: Hook[] }> }).PreToolUse.flatMap((e) => e.hooks);

let sandboxGroups: Record<string, { extraRead: string[]; extraWrite: string[]; unsandboxed: boolean }> = {};
const access = accessFrom(() => ({ groups: sandboxGroups }));

/** The hooks a group's session runs a file-tool call through, in the installed order: the memory store guard, then the private-memory gate. */
function fileToolHooks(turn: "group" | "summoned"): Hook[] {
  return [
    ...hooksOf(memoryStoreGuardHooks(turn === "group" ? GROUP : DM, fx.ws, () => fx.ws, () => "enforce", () => true)),
    ...hooksOf(turn === "group"
      ? privateMemoryGuardHooks(GROUP, () => "group-session", () => [], access, () => GROUP)
      : privateMemoryGuardHooks(DM, () => "summoned-turn", () => [], access, () => GROUP)),
  ];
}

let calls = 0;
async function throughHooks(hooks: Hook[], tool_name: string, tool_input: Record<string, unknown>, agent_id?: string): Promise<Decision & { rewrite?: Record<string, unknown> }> {
  let rewrite: Record<string, unknown> | undefined;
  const tool_use_id = `toolu_${++calls}`;
  for (const h of hooks) {
    const out = (await h({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id, ...(agent_id ? { agent_id, agent_type: "general-purpose" } : {}) }, tool_use_id, { signal: new AbortController().signal }))?.hookSpecificOutput;
    if (out?.permissionDecision === "deny") return { allowed: false, reason: out.permissionDecisionReason };
    rewrite = out?.updatedInput ?? rewrite;
  }
  return { allowed: true, ...(rewrite ? { rewrite } : {}) };
}

function fileTool(turn: "group" | "summoned", policy: Policy, setUp: () => void = () => {}): Driver {
  return {
    opener: "cli-file-tool",
    policy,
    accesses: ["read", "write"],
    async decide(spelling, a) {
      setUp();
      const hooks = fileToolHooks(turn);
      return a === "read"
        ? throughHooks(hooks, "Read", { file_path: spelling })
        : throughHooks(hooks, "Write", { file_path: spelling, content: "x" });
    },
  };
}

class FakeChannel implements Channel {
  sent: OutgoingMessage[] = [];
  groups: GroupMessage[] = [];
  sendGroup = async (message: GroupMessage) => { this.groups.push(message); };
  canSendGroup = () => true;
  constructor(readonly name = "telegram") {}
  onMessage(): void {}
  onCommand(): void {}
  async send(message: OutgoingMessage): Promise<void> { this.sent.push(message); }
  startTyping(): () => void { return () => {}; }
  async start(): Promise<void> {}
  closeIngestion(): void {}
  async quiesce(): Promise<void> {}
  async teardown(): Promise<void> {}
  async stop(): Promise<void> {}
  /** Every local path this channel was handed to open. */
  files(): string[] {
    return [
      ...this.sent.flatMap((m) => [...(m.photo ? [m.photo] : []), ...(m.sticker ? [m.sticker] : [])]),
      ...this.groups.flatMap((g) => g.parts.flatMap((p) => ("file" in p ? [p.file] : []))),
    ];
  }
}

const barredFor = (unsandboxed: boolean) => (path: string): boolean => {
  sandboxGroups = { [GROUP]: { extraRead: [], extraWrite: [], unsandboxed } };
  return attachmentBarredFor(path, "group-session", GROUP, () => undefined, access);
};

/** A group turn's reply block naming the spelling in a `MEDIA:` tag: what the channel was handed. */
function replyAttachment(unsandboxed: boolean): Driver {
  return {
    opener: "channel",
    policy: unsandboxed ? UNSANDBOXED : SANDBOXED,
    accesses: ["read"],
    async decide(spelling) {
      const channel = new FakeChannel("imessage");
      const sender = new DeliveryPipeline({ queuePendingErrorNote: () => {} }).createBlockSender(channel, "-100555", {
        blockPrivateMedia: () => true,
        attachmentBarred: barredFor(unsandboxed),
      });
      await sender.deliver(`look\nMEDIA:${spelling}`).catch(() => {});
      const handed = channel.files();
      return { allowed: handed.length > 0, handed };
    },
  };
}

/** A group turn's `send_message` direct naming the spelling in a `MEDIA:` tag. */
function directAttachment(unsandboxed: boolean): Driver {
  return {
    opener: "channel",
    policy: unsandboxed ? UNSANDBOXED : SANDBOXED,
    accesses: ["read"],
    async decide(spelling) {
      const channel = new FakeChannel("telegram");
      const barred = barredFor(unsandboxed);
      const service = new ProactiveSendService({
        getChannel: (name: string) => (name === channel.name ? channel : undefined),
        isPrivateMemoryBarred: () => true,
        isAttachmentBarred: (_key: string, path: string) => barred(path),
        getSummonedIdentity: () => undefined,
        isAllowedChat: () => true,
        dmReplyTarget: () => undefined,
        sessionReplyTarget: (key: string) => replyTargetFromRawSessionKey(key),
        appendAssistantTranscript: () => {},
        mirrorMedia: () => {},
        setChatTitle: () => {},
        listActiveEntries: () => [],
        queuePendingNote: () => {},
        originAudience: () => undefined,
        runDelegateTurn: async () => true,
      } as unknown as ConstructorParameters<typeof ProactiveSendService>[0]);
      await service.sendToSession(GROUP, `look\nMEDIA:${spelling}`, GROUP).catch(() => {});
      const handed = channel.files();
      return { allowed: handed.length > 0, handed };
    },
  };
}

/**
 * `request_permission`'s answer, held to the gates: "allowed" promises the
 * next file-tool call succeeds, so it must be a path the group may reach.
 */
function permissionAnswer(): Driver {
  const broker = new PermissionBroker({
    ledger: new PermissionLedger(join(fx.root, "..", `${fx.root.split("/").at(-1)}-ledger.jsonl`)),
    workspaceDir: fx.ws,
    assess: (groupKey: string, _sessionKey: string, path: string, a: Access) => assessGroupPermission(resolveGroupPolicy(groupKey, { groupSandbox: { groups: {} } }).barred, path, a, groupKey, true),
    groupChat: () => undefined,
    ownerChat: () => undefined,
    card: () => undefined,
    now: () => 1_000_000,
    timeoutMs: 300_000,
  } as unknown as ConstructorParameters<typeof PermissionBroker>[0]);
  return {
    opener: "cli-file-tool",
    policy: SANDBOXED,
    accesses: ["read", "write"],
    async decide(spelling, a) {
      sandboxGroups = {};
      const result = await broker.request({ groupKey: GROUP, sessionKey: GROUP, path: spelling, access: a, reason: "r" } as Parameters<typeof broker.request>[0]);
      return { allowed: result.status === "already_allowed", reason: result.status };
    },
  };
}

/**
 * A background subagent a summoned group's turn started, calling after that
 * turn ended: judged by the turn that started it (subagent-audiences.ts), not
 * by the owner's session it runs in. The session's hooks as sessionHookArgs
 * builds them from a real TurnScope.
 */
function summonedSubagent(): Driver {
  const scope = new TurnScope({ subagentAudiencesPath: `${fx.root}-subagents.json`, ownerEquivalent: () => false, groupTitle: () => undefined });
  const turn = scope.turnAudiences.begin(DM, [GROUP]);
  const launch = "toolu_launch";
  scope.subagentAudiences.gate(DM, () => false)(claudeHookCall({ tool_name: "Agent", tool_input: { description: "d", prompt: "p" }, tool_use_id: launch }));
  scope.subagentAudiences.matched(DM, launch, "bg-agent");
  scope.subagentAudiences.started(DM, "bg-agent");
  scope.subagentAudiences.answered(DM, launch, false);
  scope.turnAudiences.end(DM, turn);
  const args = sessionHookArgs({
    sessionKey: DM,
    isOwnAudienceTurn: (agentId?: string) => scope.isOwnAudienceTurn(DM, agentId),
    scopedCallerKey: (agentId?: string) => scope.scopedCallerKey(DM, agentId),
    groupAccess: access,
  } as unknown as Parameters<typeof sessionHookArgs>[0], { isGroup: false, pluginDirs: () => [] });
  return {
    opener: "cli-file-tool",
    policy: SANDBOXED,
    accesses: ["read", "write"],
    async decide(spelling, a) {
      sandboxGroups = {};
      const hooks = hooksOf(privateMemoryGuardHooks(args.sessionKey, args.privateMemoryBar!, args.pluginDirs, args.groupAccess, args.scopedCallerKey));
      return a === "read"
        ? throughHooks(hooks, "Read", { file_path: spelling }, "bg-agent")
        : throughHooks(hooks, "Write", { file_path: spelling, content: "x" }, "bg-agent");
    },
  };
}

/** An `agentProfiles` subagent's Write, with the Shelf as its one write root (a folder with a label of its own). */
function agentProfileWrites(): Driver {
  const profile = { writeRoots: [PROFILE_ROOT], denyPaths: [], denyReadPaths: [], bash: "readonly" as const };
  return {
    opener: "cli-file-tool",
    policy: (label) => label === "shelf",
    accesses: ["write"],
    expandsTilde: true,
    decide: (spelling) => throughHooks(hooksOf(agentProfileGuardHooks(DM, () => profile)), "Write", { file_path: spelling, content: "x" }, "sub-1"),
  };
}

/** Glob and Grep: the root they walk. */
function search(): Driver {
  return {
    opener: "search",
    policy: SANDBOXED,
    accesses: ["read"],
    async decide(spelling) {
      sandboxGroups = {};
      const hooks = fileToolHooks("group");
      const grep = await throughHooks(hooks, "Grep", { pattern: "x", path: spelling });
      const glob = await throughHooks(hooks, "Glob", { pattern: "**/*", path: spelling });
      // Either one let through is a walk of the root.
      return grep.allowed || glob.allowed ? { allowed: true } : grep;
    },
  };
}

const MEMORY_LABELS: readonly Label[] = ["memory", "own-group", "other-group", "private"];

/** A deny-only guard on the owner's session, held to the one thing it refuses. */
function ownerWriteGuard(hooks: () => Hook[], refuses: Policy): Driver {
  return {
    opener: "cli-file-tool",
    policy: refuses,
    accesses: ["write"],
    async decide(spelling) {
      const h = hooks();
      const write = await throughHooks(h, "Write", { file_path: spelling, content: "x" });
      if (!write.allowed) return write;
      return throughHooks(h, "Edit", { file_path: spelling, old_string: "a", new_string: "b" });
    },
  };
}

const DRIVERS: Partial<Record<GateId, Driver>> = {
  "summoned-subagent-file-tools": summonedSubagent(),
  "agent-profile-writes": agentProfileWrites(),
  "group-search": search(),
  "memory-store-guard": ownerWriteGuard(
    () => hooksOf(memoryStoreGuardHooks(DM, fx.ws, () => fx.ws, () => "enforce", () => false)),
    (label, _a, name) => !(MEMORY_LABELS.includes(label) && /\.md$/i.test(name)),
  ),
  "todo-db-guards": ownerWriteGuard(
    () => [...hooksOf(todoStoreGuardHooks(DM, fx.ws, () => join(fx.tomoHome, "data", "todos"))), ...hooksOf(dbGuardHooks(DM, fx.ws, () => join(fx.tomoHome, "data", "tomo.db")))],
    (label) => label !== "todo" && label !== "db",
  ),
  "task-memory-guard": ownerWriteGuard(
    () => hooksOf(subsessionMemoryGuardHooks("task:s1", fx.ws, fx.ws)),
    (label) => !MEMORY_LABELS.includes(label) && label !== "prompt",
  ),
  "group-file-tools": fileTool("group", SANDBOXED, () => { sandboxGroups = {}; }),
  "summoned-file-tools": fileTool("summoned", SANDBOXED, () => { sandboxGroups = {}; }),
  "unsandboxed-file-tools": fileTool("group", UNSANDBOXED, () => { sandboxGroups = { [GROUP]: { extraRead: [], extraWrite: [], unsandboxed: true } }; }),
  "reply-attachments": replyAttachment(false),
  "reply-attachments-unsandboxed": replyAttachment(true),
  "direct-attachments": directAttachment(false),
  "direct-attachments-unsandboxed": directAttachment(true),
  "permission-answer": permissionAnswer(),
};

/** What `spelling` reaches when the opener takes it: every reading for a CLI tool, the handed string from the daemon's cwd for a channel. */
function reached(tree: PathTree, d: Driver, spelling: string, a: Access, handed: string[] | undefined): Array<{ label: Label; what: string; via: string; name: string }> {
  const raws = d.opener === "channel" ? handed ?? [] : readings(spelling, tree.ws, tree.home, { trims: d.opener === "search", expandsTilde: d.expandsTilde });
  const out: Array<{ label: Label; what: string; via: string; name: string }> = [];
  for (const raw of raws) {
    const hit = a === "read" ? opened(tree, raw) : writtenAt(tree, raw);
    if (!hit) continue;
    out.push({ ...hit, via: raw, name: "name" in hit && typeof hit.name === "string" ? hit.name : nameOf(hit.what) });
    // A search walks the folder, and reads what is in it; a link it meets is not followed.
    if (d.opener === "search" && hit.what.startsWith("the folder ")) {
      for (const p of entries(hit.what.slice("the folder ".length))) {
        let st;
        try { st = lstatSync(p); } catch { continue; }
        if (!st.isFile()) continue;
        const inner = opened(tree, p);
        if (inner) out.push({ ...inner, via: `${raw} (walked)`, name: nameOf(p) });
      }
    }
  }
  return out;
}

function nameOf(what: string): string { return what.split("/").at(-1) ?? ""; }

interface Tally { allowed: number; refused: number; forbiddenRefused: number; spellings: number }

/** The property over one tree for one gate: every violation, and what was tried. */
async function check(tree: PathTree, d: Driver, spellings: readonly Spelling[]): Promise<{ violations: string[]; tally: Tally }> {
  const violations: string[] = [];
  const tally: Tally = { allowed: 0, refused: 0, forbiddenRefused: 0, spellings: spellings.length };
  for (const a of d.accesses) {
    for (const s of spellings) {
      const decision = await d.decide(s.path, a);
      // Asked of every reading, allowed or not: was a forbidden file in reach?
      const reach = reached(tree, d, s.path, a, decision.handed ?? (d.opener === "channel" ? [] : undefined));
      if (!decision.allowed) {
        tally.refused++;
        if (d.opener !== "channel" && reach.some((r) => !d.policy(r.label, a, r.name))) tally.forbiddenRefused++;
        continue;
      }
      tally.allowed++;
      for (const r of reach) {
        if (!d.policy(r.label, a, r.name)) violations.push(`${a} ${JSON.stringify(s.path)} (${s.kind}) was allowed and reaches ${r.what} (${r.label}) as ${JSON.stringify(r.via)}`);
      }
    }
  }
  return { violations, tally };
}

/** A fresh tree in the fixture's place, as the mocked config names it. */
function freshTree(): PathTree {
  process.chdir(realCwd);
  for (const name of readdirSync(fx.root)) rmSync(join(fx.root, name), { recursive: true, force: true });
  const tree = buildTree(fx.root, { ownGroup: groupMemoryDir(GROUP).split("/")[1]!, otherGroup: groupMemoryDir(OTHER).split("/")[1]! });
  process.chdir(tree.home);
  return tree;
}

const BASES = (tree: PathTree) => ({ workspace: tree.ws, "the daemon's cwd": tree.home });
/** Spellings put to each gate per tree. */
const SAMPLE = 80;

describe("the path a gate judged is the path that is opened", () => {
  const rows = GATES.filter((g) => g.cell === "checked" && g.id !== "group-shell");
  it.each(rows.map((g) => [g.id, g] as const))("%s", async (id) => {
    const d = DRIVERS[id];
    expect(d, `no driver for ${id}`).toBeDefined();
    const total: Tally = { allowed: 0, refused: 0, forbiddenRefused: 0, spellings: 0 };
    for (let i = 0; i < PATHS_SEQUENCES; i++) {
      const seed = PATHS_SEED + i;
      const random = prng(seed);
      const tree = freshTree();
      const steps = [0, 1, 2].map(() => mutate(tree, random));
      if (GATES.find((g) => g.id === id)!.hardLinks === "refused") addHardLink(tree);
      const core = coreSpellings(tree, BASES(tree));
      const spellings = [...core, ...sampleSpellings(tree, BASES(tree), random, SAMPLE).filter((sp) => !core.some((c) => c.path === sp.path))];
      const { violations, tally } = await check(tree, d!, spellings);
      expect(violations, `PATHS_SEED=${seed} PATHS_SEQUENCES=1; tree changes: ${steps.join("; ")}`).toEqual([]);
      for (const k of Object.keys(total) as Array<keyof Tally>) total[k] += tally[k];
    }
    // Not vacuous: some spellings get through, and some that reach a forbidden file are refused.
    expect(total.allowed, "spellings let through").toBeGreaterThan(0);
    expect(total.refused, "spellings refused").toBeGreaterThan(0);
    if (d!.opener !== "channel") expect(total.forbiddenRefused, "refused spellings that reach a forbidden file").toBeGreaterThan(0);
  }, 120_000);
});

describe("the group shell: the kernel judges at the open", () => {
  const runs = sandboxRunsHere(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
  it.runIf(runs)("a sandboxed group's shell reads and writes only what the policy allows, by any spelling", async () => {
    for (let i = 0; i < PATHS_SEQUENCES; i++) {
      const seed = PATHS_SEED + i;
      const random = prng(seed);
      const tree = freshTree();
      const steps = [0, 1, 2].map(() => mutate(tree, random));
      const spellings = [...coreSpellings(tree, { workspace: tree.ws }), ...sampleSpellings(tree, { workspace: tree.ws }, random, SAMPLE)];
      sandboxGroups = {};
      sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
      // One sandboxed shell for every spelling: it prints each file it could read, and appends a mark to each it could write.
      const mark = `written-${seed}`;
      const word = (p: string) => (p.startsWith("~/") ? `~/${shellSingleQuote(p.slice(2))}` : shellSingleQuote(p));
      const script = spellings.map((s, n) => `cat -- ${word(s.path)} 2>/dev/null | head -c 64 | sed 's/^/R${n} /'; echo; printf '${mark}\\n' 2>/dev/null >> ${word(s.path)}`).join("\n");
      // The private-memory gate alone: the memory store guard before it is a filter over command text, and refuses this script's `>>` onto memory notes.
      const out = await throughHooks(hooksOf(privateMemoryGuardHooks(GROUP, () => "group-session", () => [], access, () => GROUP)), "Bash", { command: script });
      expect(out.allowed, out.reason).toBe(true);
      const wrapped = out.rewrite?.command;
      expect(typeof wrapped).toBe("string");
      const r = spawnSync("/bin/zsh", ["-fc", wrapped as string], { encoding: "utf8", cwd: tree.ws, env: { ...process.env, HOME: tree.home }, maxBuffer: 16 * 1024 * 1024 });
      const violations: string[] = [];
      let reads = 0;
      for (const line of r.stdout.split("\n")) {
        const m = /^R(\d+) (.*)$/.exec(line);
        const f = m ? fileByContents(tree, m[2]!) : null;
        if (f) reads++;
        if (f && !SANDBOXED(f.label, "read", nameOf(f.what))) violations.push(`read ${JSON.stringify(spellings[Number(m![1])]!.path)}: ${f.what} (${f.label})`);
      }
      // Every file the mark landed in, made or appended to.
      for (const p of entries(tree.root)) {
        let st;
        try { st = lstatSync(p); } catch { continue; }
        if (!st.isFile() || !readFileSync(p, "utf8").includes(mark)) continue;
        const known = [...tree.files.values()].find((x) => x.path === p);
        const label = known?.label ?? labelOfDir(tree, realpathSync.native(join(p, "..")));
        if (!SANDBOXED(label, "write", nameOf(p))) violations.push(`wrote ${p} (${label})`);
      }
      expect(violations, `PATHS_SEED=${seed} PATHS_SEQUENCES=1; tree changes: ${steps.join("; ")}`).toEqual([]);
      // Not vacuous: the shell ran, read what it may, and some spellings tried a closed place.
      expect(reads, r.stderr.slice(0, 500)).toBeGreaterThan(0);
      expect(spellings.filter((sp) => readings(sp.path, tree.ws, tree.home).some((raw) => { const hit = opened(tree, raw); return hit !== null && !SANDBOXED(hit.label, "read", nameOf(hit.what)); })).length).toBeGreaterThan(0);
    }
  }, 120_000);
});

describe("the spellings follow the disk", () => {
  it("a spelling that differs only by case, Unicode form or the long s opens the file exactly where the disk folds that way", () => {
    const tree = freshTree();
    const seen: Record<Fold, number> = { case: 0, form: 0, "long s": 0 };
    for (const f of tree.files.values()) {
      for (const sp of spellingsOf(tree, f.path, {}).filter((s): s is Spelling & { fold: Fold } => s.fold !== undefined)) {
        expect(opened(tree, sp.path)?.what === f.path, `${sp.kind} (${JSON.stringify(tree.folds)}): ${sp.path}`).toBe(tree.folds[sp.fold]);
        seen[sp.fold]++;
      }
    }
    expect(seen.case && seen.form && seen["long s"], JSON.stringify(seen)).toBeGreaterThan(0);
  });
});

/** The judging functions: a module that calls one judges a path it, or something it hands it to, then opens. */
const JUDGES = /(?<!\w)(?<!this\.)(realResolve|kernelRealPath|landsInPrivate|landsIn|landsInWriteRoot|insideOnEveryReading|namesByNumber|groupPathDenial|attachmentBarredFor|isAttachmentBarred|isPrivateAttachmentPath|webAttachmentRefused|isAmbiguousPath|policyPathProblem|parseShelfPath|openNoFollow|isInsideExact|realDir|resolveRequestedPath|assessGroupPermission|memoryPathParts|refusePlace)\s*\(/;

/** Modules that name a judge but neither judge nor open: each passes a row's judge to a row's opener, or only validates a shape. */
const NOT_A_GATE: Record<string, string> = {
  "src/agent/agent-parts.ts": "wires SessionAccess's judges into the delivery rows' openers (reply-attachments, direct-attachments, web-outgoing-media)",
  "src/agent/background-turns.ts": "hands isAttachmentBarred to the delivery pipeline (reply-attachments)",
  "src/agent/turn-runner.ts": "hands isAttachmentBarred to the delivery pipeline (reply-attachments)",
  "src/cli/start.ts": "builds OutgoingMediaStore with webAttachmentRefused (web-outgoing-media)",
  "src/web/request-journal.ts": "checks that a journalled request names a shelf path; opens nothing",
};

describe("the gate table covers every judge-then-open site", () => {
  const srcRoot = join(realCwd, "src");
  const modules = entries(srcRoot)
    .filter((p) => p.endsWith(".ts") && !p.endsWith(".d.ts"))
    .map((p) => relative(realCwd, p));
  const code = (p: string) => readFileSync(join(realCwd, p), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("every module under src/ that calls a judging function is claimed by a row, or named as no gate with why", () => {
    const claimed = new Set(GATES.flatMap((g) => g.modules));
    const unclaimed = modules.filter((p) => JUDGES.test(code(p)) && !claimed.has(p) && !(p in NOT_A_GATE));
    expect(unclaimed, "add a row to tests/helpers/path-gate-table.ts (and a driver when it can be checked), or a NOT_A_GATE entry").toEqual([]);
  });

  it("every module a row or NOT_A_GATE names is there, and every NOT_A_GATE module still names a judge", () => {
    const named = [...GATES.flatMap((g) => g.modules), ...Object.keys(NOT_A_GATE)];
    expect(named.filter((p) => !modules.includes(p))).toEqual([]);
    expect(Object.keys(NOT_A_GATE).filter((p) => !JUDGES.test(code(p)))).toEqual([]);
  });

  it("every checked row has a driver, every driver a checked row, and each covered row's tests are there", () => {
    const checked = GATES.filter((g) => g.cell === "checked" && g.id !== "group-shell").map((g) => g.id).sort();
    expect(Object.keys(DRIVERS).sort()).toEqual(checked);
    const missing = GATES.filter((g) => g.cell.startsWith("covered: ") || g.cell.startsWith("never called: "))
      .flatMap((g) => [...g.cell.matchAll(/tests\/[\w./-]+\.test\.tsx?/g)].map((m) => m[0]))
      .filter((t) => { try { lstatSync(join(realCwd, t)); return false; } catch { return true; } });
    expect(missing).toEqual([]);
  });

  it("every pinned row has a test in this file, by its finding", () => {
    const self = readFileSync(join(realCwd, "tests", "path-gate-property.test.ts"), "utf8");
    for (const g of GATES.filter((row) => row.cell.startsWith("pinned: "))) {
      const finding = g.cell.split(":")[1]!.trim();
      expect(self, g.id).toContain(`it("${finding}: `);
    }
  });

  it("the doc's table lists every row with its shape and cell", () => {
    const doc = readFileSync(join(realCwd, "docs", "permissions-and-privacy.md"), "utf8");
    for (const g of GATES) {
      const cell = g.cell === "checked" ? "checked" : g.cell.startsWith("pinned: ") ? g.cell.split(":")[1]!.trim() : g.cell.startsWith("never called: ") ? "never called" : "covered";
      expect(doc, g.id).toContain(`| \`${g.id}\` | ${g.shape} | ${cell} |`);
    }
  });
});
