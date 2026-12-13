import { describe, expect, it, vi } from "vitest";
import { LocalBackend, turnEnd, type LocalBackendDeps } from "../src/agent/subsessions/backend.js";

function deps(): LocalBackendDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    runTaskTurn: vi.fn(async (key: string, prompt: string, opts: { bare: boolean }) => { calls.push(`run ${key} ${prompt} ${opts.bare}`); return { ok: true as const }; }),
    stopSession: vi.fn(async (key: string, ms: number) => { calls.push(`stop ${key} ${ms}`); }),
    closeSession: vi.fn((key: string) => { calls.push(`close ${key}`); }),
    hasTurnInFlight: vi.fn((key: string) => key === "task:s1"),
    hasBackgroundWork: vi.fn((key: string) => key === "task:s1"),
    hasLiveSession: vi.fn((key: string) => key === "task:s1"),
    hasSdkSession: vi.fn((key: string) => key === "task:s1"),
    ensureRegistryEntry: vi.fn((key: string) => { calls.push(`ensure ${key}`); }),
    unlinkRegistryEntry: vi.fn((key: string) => { calls.push(`unlink ${key}`); }),
    contextUsage: vi.fn((key: string) => (key === "task:s1" ? { used: 10, estimated: false } : undefined)),
  };
}

describe("LocalBackend", () => {
  const s1 = { id: "s1", sessionKey: "task:s1" };
  const s2 = { id: "s2", sessionKey: "task:s2" };

  it("runs a turn on the task's session key, passing bare through", async () => {
    const d = deps();
    const backend = new LocalBackend(d);
    expect(backend.kind).toBe("local");
    await expect(backend.runTurn(s1, { prompt: "hi", bare: false })).resolves.toEqual({ ok: true });
    await backend.runTurn(s1, { prompt: "/compact x", bare: true });
    expect(d.calls).toEqual(["run task:s1 hi false", "run task:s1 /compact x true"]);
  });

  it("maps every session question to the key's registry and live session", async () => {
    const d = deps();
    const backend = new LocalBackend(d);
    expect(backend.hasTurnInFlight(s1)).toBe(true);
    expect(backend.hasTurnInFlight(s2)).toBe(false);
    expect(backend.hasBackgroundWork(s1)).toBe(true);
    expect(backend.hasLiveSession(s2)).toBe(false);
    expect(backend.hasSession(s1)).toBe(true);
    expect(backend.hasSession(s2)).toBe(false);
    expect(backend.contextUsage(s1)).toEqual({ used: 10, estimated: false });
    expect(backend.contextUsage(s2)).toBeUndefined();
    backend.ensureSession(s2);
    backend.unlinkSession(s2);
    backend.close(s1);
    await backend.stop(s1, 5);
    expect(d.calls).toEqual(["ensure task:s2", "unlink task:s2", "close task:s1", "stop task:s1 5"]);
  });

  it("answers no for optional plumbing the agent does not provide", () => {
    const d = deps();
    delete d.hasTurnInFlight; delete d.hasBackgroundWork; delete d.hasLiveSession; delete d.closeSession;
    const backend = new LocalBackend(d);
    expect(backend.hasTurnInFlight(s1)).toBe(false);
    expect(backend.hasBackgroundWork(s1)).toBe(false);
    expect(backend.hasLiveSession(s1)).toBe(false);
    expect(() => backend.close(s1)).not.toThrow();
  });
});

describe("turn end contract shared by the local, ACP and managed adapters", () => {
  it("an interrupt only reclassifies an actual stop; shutdown never settles input", () => {
    expect(turnEnd({ ok: false, stopped: true }, false)).toEqual({ kind: "stopped" });
    expect(turnEnd({ ok: false, stopped: true }, true)).toEqual({ kind: "interrupted" });
    expect(turnEnd({ ok: false, shutdown: true }, true)).toEqual({ kind: "shutdown" });
    expect(turnEnd({ ok: true, response: "answer" }, true)).toMatchObject({ kind: "completed", response: "answer" });
    expect(turnEnd({ ok: false, failure: { detail: "failed" } }, true)).toEqual({ kind: "failed", failure: { detail: "failed" } });
  });

  it("the same budget can stop earlier work or the sent prompt; only the latter settles", () => {
    const budget = { spentCents: 501, capCents: 500 };
    expect(turnEnd({ ok: true, budget }, false)).toMatchObject({ kind: "completed", budget });
    expect(turnEnd({ ok: true, budget: { ...budget, unsent: true } }, false)).toMatchObject({ kind: "budgetBeforeSend", budget });
  });
});
