/**
 * Starting an agent CLI task (backend acp): the hard rules hold (switch on,
 * the owner's own conversation, no secret in the brief, a cwd inside
 * acp.roots), the record keeps the agent
 * and where it works, and its turns run on the acp backend, never locally.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SUBSESSIONS } from "../src/config/subsessions.js";
import { SubsessionService } from "../src/agent/subsessions/service.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import { ACP_TRAITS, type TaskBackend } from "../src/agent/subsessions/backend.js";
import { acpPlace } from "../src/agent/acp/wiring.js";
import { buildTaskOwnerTools } from "../src/mcp/subsession-tools.js";
import { formatStartEvent } from "../src/agent/subsessions/prompt.js";
import { configLoader } from "./helpers/config-loader.js";

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-acp-spawn-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface H {
  service: SubsessionService;
  store: SubsessionStore;
  acpTurns: string[];
  localTurns: string[];
  on: { acp: boolean; secretsKnown: boolean; listed: boolean; session: boolean };
}

function harness(quotaPercent = 0): H {
  const store = new SubsessionStore(join(dir, "subsessions.json"), { strictTransitions: true });
  const h = { store, acpTurns: [] as string[], localTurns: [] as string[], on: { acp: true, secretsKnown: true, listed: true, session: false } } as H;
  const fake: TaskBackend = {
    kind: "acp",
    traits: ACP_TRAITS,
    runTurn: async (record) => { h.acpTurns.push(record.sessionKey); h.service.finish(record.sessionKey, "done"); return { ok: true }; },
    stop: async () => {},
    hasSession: () => h.on.session,
    ensureSession: () => {},
    unlinkSession: () => {},
    contextUsage: () => undefined,
  };
  h.service = new SubsessionService({
    store,
    config: () => ({ ...DEFAULT_SUBSESSIONS, enabled: true }),
    runTaskTurn: async (key) => { h.localTurns.push(key); return { ok: true }; },
    noticeToScope: async () => {},
    noticeOwner: async () => {},
    queuePendingNote: () => true,
    queuePendingNoteWith: (_key, _note, also) => { try { also(); } catch { return false; } return true; },
    persistPendingNotes: () => true,
    hasPendingNote: () => false,
    wakeScope: () => {},
    contextUsage: () => undefined,
    cronJobCount: () => 0,
    removeCronJobs: () => {},
    stopSession: async () => {},
    registryReadable: () => true,
    hasSdkSession: () => false,
    ensureRegistryEntry: () => {},
    unlinkRegistryEntry: () => {},
    registryTaskKeys: () => [],
    isStopping: () => false,
    quotaReading: () => ({ window: "five_hour", percent: quotaPercent }),
    managedSecretsKnown: () => h.on.secretsKnown,
    acpBackend: () => (h.on.acp ? fake : undefined),
    ownerEquivalentScope: (key) => h.on.listed && key === "telegram:-100999",
    acpPlace: (agent, cwd, readOnly) => acpPlace({ agents: { codex: { command: "codex-acp", args: [], env: {}, label: "Codex", sessionOptions: { mode: "workspace-write" } } }, roots: [join(dir, "root")] }, join(dir, "ws"), agent, cwd, readOnly),
  });
  h.service.recoverAtStartup();
  h.service.start();
  return h;
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
};

describe("service.spawn backend acp", () => {
  it("records the agent and its scratch directory, takes the agent's own model id, and runs on the acp backend", async () => {
    const h = harness(99);
    const out = h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "acp", agent: "Codex", model: "gpt-6-luna" });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.record.backend).toBe("acp");
    expect(out.record.acp).toEqual({ agent: "codex", cwd: join(dir, "ws", "tmp", "tasks", out.record.id), scratch: true });
    expect(out.record.model).toBe("gpt-6-luna");
    // The Claude quota gate (at 99%) does not hold it: its own vendor's quota applies.
    await until(() => h.acpTurns.length > 0);
    expect(h.acpTurns).toEqual([out.record.sessionKey]);
    expect(h.localTurns).toEqual([]);
    expect(formatStartEvent(h.store.get(out.record.id)!)).toContain(`Working directory: ${out.record.acp!.cwd}`);
    // A local task still refuses a non-Claude model.
    expect(h.service.spawn("dm:owner", { title: "t", brief: "b", model: "gpt-6-luna" }).ok).toBe(false);
  });

  it("is refused while acp is off, from a group, with no agent, or with a secret in the brief", () => {
    const h = harness();
    h.on.acp = false;
    expect(h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "acp", agent: "codex" })).toMatchObject({ ok: false, error: expect.stringContaining("acp.enabled") });
    h.on.acp = true;
    expect(h.service.spawn("telegram:-100123", { title: "t", brief: "b", backend: "acp", agent: "codex" })).toMatchObject({ ok: false, error: expect.stringContaining("owner's own conversation") });
    expect(h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "acp" })).toMatchObject({ ok: false });
    expect(h.service.spawn("dm:owner", { title: "t", brief: "use ghp_abcdefghijklmnopqrstuvwxyz0123456789", backend: "acp", agent: "codex" })).toMatchObject({ ok: false, error: expect.stringContaining("GitHub token") });
    h.on.secretsKnown = false;
    expect(h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "acp", agent: "codex" })).toMatchObject({ ok: false });
    expect(h.service.spawn("dm:owner", { title: "t", brief: "b", agent: "codex" })).toMatchObject({ ok: false, error: expect.stringContaining("only for an agent CLI task") });
    expect(h.store.list()).toEqual([]);
  });

  it("is started from a groupFullAccess group, which has the owner's reach", () => {
    const h = harness();
    const out = h.service.spawn("telegram:-100999", { title: "t", brief: "b", backend: "acp", agent: "codex" });
    expect(out.ok).toBe(true);
    expect(h.store.list().map((t) => t.parentKey)).toEqual(["telegram:-100999"]);
  });

  it("stops a group's acp task once the group is taken off groupFullAccess", async () => {
    const h = harness();
    const out = h.service.spawn("telegram:-100999", { title: "t", brief: "b", backend: "acp", agent: "codex" });
    if (!out.ok) throw new Error(out.error);
    h.on.session = true; // its conversation is there to resume
    await until(() => h.acpTurns.length > 0 && h.store.get(out.record.id)?.status !== "active");
    expect(h.acpTurns).toHaveLength(1);
    h.on.listed = false;
    h.service.ownerMessage("telegram:-100999", out.record.id, "go on");
    await until(() => h.store.get(out.record.id)?.status === "failed");
    const ended = h.store.get(out.record.id)!;
    expect(ended.status).toBe("failed");
    expect(ended.transitions?.at(-1)?.reason).toContain("no longer listed");
    expect(h.acpTurns).toHaveLength(1);
  });

  it("keeps a secret out of a message to an acp task", () => {
    const h = harness();
    h.on.acp = false; // no turn runs
    const out = h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "acp", agent: "codex" });
    expect(out.ok).toBe(false);
    h.on.acp = true;
    const made = h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "acp", agent: "codex" });
    if (!made.ok) throw new Error(made.error);
    const res = h.service.ownerMessage("dm:owner", made.record.id, "here: ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(res).toMatchObject({ ok: false, reason: "secret" });
  });

  it("keeps an acp record an acp task through the table, even with its state unreadable", () => {
    const h = harness();
    h.on.acp = false;
    const made = h.store.create({ parentKey: "dm:owner", title: "t", brief: "b", acp: { agent: "codex", cwd: "/w", scratch: false } });
    expect(h.store.get(made.id)).toMatchObject({ backend: "acp", acp: { agent: "codex", cwd: "/w" } });
    h.store.update(made.id, (r) => { (r as unknown as { acp: unknown }).acp = { agent: 3 }; });
    const back = h.store.get(made.id)!;
    expect(back.backend).toBe("acp");
    expect(back.acp).toBeUndefined();
  });
});

describe("acpPlace", () => {
  it("makes Antigravity's tasks read-only, Codex's on request, and refuses it where no such mode is known", () => {
    const entry = (command: string) => ({ command, args: [], env: {}, label: "x", sessionOptions: { mode: "m" } });
    const acp = { agents: { codex: entry("codex-acp"), antigravity: entry("agy"), other: entry("/x/other") }, roots: [] };
    const at = (agent: string, readOnly?: boolean) => acpPlace(acp, "/ws", agent, undefined, readOnly);
    expect(at("antigravity")).toMatchObject({ ok: true, readOnly: true });
    expect(at("antigravity", false)).toMatchObject({ ok: false, error: expect.stringContaining("read-only") });
    expect(at("codex")).not.toHaveProperty("readOnly");
    expect(at("codex", true)).toMatchObject({ ok: true, readOnly: true });
    expect(at("other", true)).toMatchObject({ ok: false });
  });
  const agents = { codex: { command: "x", args: [], env: {}, label: "Codex", sessionOptions: {} } };
  it("defaults to the scratch directory, and wants a known agent", () => {
    expect(acpPlace({ agents, roots: [] }, "/ws", "codex")).toEqual({ ok: true, agent: "codex", cwd: "/ws/tmp/tasks", scratch: true });
    expect(acpPlace({ agents, roots: [] }, "/ws", "agy").ok).toBe(false);
  });
  it("refuses a cwd Antigravity can't be granted, before there is a task", () => {
    mkdirSync(join(dir, "odd (copy)"));
    const at = (agent: string) => acpPlace({ agents: { ...agents, antigravity: { ...agents.codex, command: "agy" } }, roots: [dir] }, "/ws", agent, join(dir, "odd (copy)"));
    expect(at("antigravity")).toMatchObject({ ok: false, error: expect.stringContaining("can't be granted") });
    expect(at("codex").ok).toBe(true);
  });
  it("takes a cwd only inside a root, by real path", () => {
    const root = join(dir, "root");
    mkdirSync(join(root, "proj"), { recursive: true });
    mkdirSync(join(dir, "elsewhere"));
    symlinkSync(join(dir, "elsewhere"), join(root, "escape"));
    const at = (cwd: string, roots = [root]) => acpPlace({ agents, roots }, "/ws", "codex", cwd);
    expect(at(join(root, "proj"))).toEqual({ ok: true, agent: "codex", cwd: realpathSync(join(root, "proj")) });
    expect(at(join(dir, "elsewhere")).ok).toBe(false);
    expect(at(join(root, "escape")).ok).toBe(false);
    expect(at(join(root, "missing")).ok).toBe(false);
    expect(at(join(root, "proj"), []).ok).toBe(false);
    expect(at(`${root}-sibling`).ok).toBe(false);
  });
});

describe("task_spawn backend acp", () => {
  it("needs acp on and a configured agent; whether the owner asked for it is the main session's call", async () => {
    const h = harness();
    const on: { agents?: Record<string, { label: string }> } = {};
    const spawnTool = buildTaskOwnerTools({ service: () => h.service, scope: () => "dm:owner", acpAgents: () => on.agents })
      .find((t) => t.name === "task_spawn")!;
    const call = async (args: Record<string, unknown>) => ((await spawnTool.handler({ title: "t", brief: "b", backend: "acp", ...args } as never, {})).content[0] as { text: string }).text;
    expect(await call({ agent: "codex" })).toContain("acp.enabled is false");
    on.agents = { codex: { label: "Codex" } };
    expect(await call({ agent: "agy" })).toContain('no agent "agy"');
    expect(await call({ agent: "codex", budget_usd: 1 })).toContain("only for backend \"managed\"");
    const ok = await call({ agent: "codex" });
    expect(ok).toContain("Started s1");
    expect(ok).toContain("runs in codex");
    expect(h.store.get("s1")?.backend).toBe("acp");
    expect(await call({ agent: "codex", read_only: true })).toContain("read-only: it can't write there");
    expect(h.store.get("s2")?.acp?.readOnly).toBe(true);
    expect(await call({ backend: "local", read_only: true })).toContain("only for backend \"acp\"");
    expect(await call({})).toBe('task_spawn failed: backend "acp" needs agent (configured: codex).');
    expect(await call({ agent: "codex", repo: "a/b" })).toBe('task_spawn failed: budget_usd, repo and branch are only for backend "managed".');
    on.agents = {};
    expect(await call({})).toBe('task_spawn failed: backend "acp" needs agent (configured: none).');
    expect(await call({ agent: "codex" })).toBe('task_spawn failed: no agent "codex" in acp.agents (configured: none).');
    // Without cloud tasks set up at all.
    expect(await call({ backend: "managed" })).toBe("task_spawn failed: cloud tasks are not set up.");
    expect(await call({ backend: "local", branch: "main" })).toBe('task_spawn failed: repo and branch are only for backend "managed" (a local task works in the owner\'s own checkouts).');
  });
});

describe("acp config", () => {
  const loader = configLoader("tomo-acp-config-");
  it("is off by default, with a pinned Codex entry", async () => {
    const { config } = await loader.load();
    expect(config.acp.enabled).toBe(false);
    expect(config.acp.agents.codex).toMatchObject({ command: "codex-acp", label: "Codex", sessionOptions: { mode: "workspace-write" }, env: { INITIAL_AGENT_MODE: "workspace-write" } });
    expect(config.acp.roots).toEqual([]);
  });
  it("merges an entry over the built-in one, expands roots, and refuses npx", async () => {
    const { config, configIssues } = await loader.load({ acp: { enabled: true, roots: ["~/Developer"], agents: {
      codex: { command: "/opt/codex-acp/bin/codex-acp", env: { CODEX_PATH: "/x/codex" } },
      other: { command: "npx" },
    } } });
    expect(config.acp.enabled).toBe(true);
    expect(config.acp.agents.codex).toMatchObject({ command: "/opt/codex-acp/bin/codex-acp", env: { INITIAL_AGENT_MODE: "workspace-write", CODEX_PATH: "/x/codex" }, sessionOptions: { mode: "workspace-write" } });
    expect(config.acp.agents.other).toBeUndefined();
    expect(configIssues.some((i) => i.includes("acp.agents.other"))).toBe(true);
    expect(config.acp.roots).toEqual([join(loader.home(), "Developer")]);
  });
  it("has a read-only Antigravity entry whose arguments, mode and variables are fixed", async () => {
    const { config, configIssues } = await loader.load({ acp: { agents: {
      antigravity: { command: "/opt/agy/agy", sessionOptions: { thought_level: "high" } },
      gem: { command: "/opt/agy/agy", label: "Gem" },
      skip: { command: "/opt/agy/agy", args: ["acp", "--sandbox", "--disable-telemetry", "--dangerously-skip-permissions"] },
      bare: { command: "/opt/agy/agy", args: ["acp"] },
      renamed: { command: "/opt/agy/antigravity", args: ["acp"], sessionOptions: { mode: "default" } },
      versioned: { command: "/opt/agy-1.5.32", args: ["acp"], sessionOptions: { mode: "default" } },
      swapped: { command: "/opt/agy/agy", args: ["acp", "--dangerously-skip-permissions", "--disable-telemetry"] },
      auto: { command: "/opt/agy/agy", sessionOptions: { mode: "auto" } },
      vars: { command: "/opt/agy/agy", env: { AGY_CLI_ALLOW_AUTO_AGENT_MODE_WITHOUT_SANDBOX: "1" } },
    } } });
    const fixed = { args: ["acp", "--sandbox", "--disable-telemetry"], env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } };
    expect(config.acp.agents.antigravity).toEqual({ ...fixed, command: "/opt/agy/agy", label: "Antigravity", sessionOptions: { mode: "default", thought_level: "high" } });
    expect(config.acp.agents.gem).toMatchObject({ ...fixed, label: "Gem", sessionOptions: { mode: "default" } });
    for (const name of ["skip", "bare", "renamed", "versioned", "swapped", "auto", "vars"]) {
      expect(config.acp.agents[name]).toBeUndefined();
      expect(configIssues.some((i) => i.startsWith(`acp.agents.${name}:`))).toBe(true);
    }
  });
  it("leaves out an agent that would run unfenced", async () => {
    const { config, configIssues } = await loader.load({ acp: { agents: {
      codex: { sessionOptions: { mode: "agent" } },
      bare: { command: "/x/some-agent", sessionOptions: {} },
      wrapped: { command: "/opt/bin/codex-acp", sessionOptions: { model: "x" } },
      fine: { command: "/opt/bin/codex-acp", sessionOptions: { mode: "read-only" } },
    } } });
    expect(Object.keys(config.acp.agents).sort()).toEqual(["antigravity", "fine"]);
    for (const name of ["codex", "bare", "wrapped"]) expect(configIssues.some((i) => i.startsWith(`acp.agents.${name}:`))).toBe(true);
  });
});
