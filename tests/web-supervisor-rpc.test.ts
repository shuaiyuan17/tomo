import { describe, expect, it } from "vitest";
import { answerRpc } from "../src/web/supervisor-rpc.js";
import { rpcSchema, type Rpc } from "../src/web/protocol.js";
import type { WebChannel } from "../src/channels/web.js";

const EPOCH = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

/** Every RPC the schema declares, with whether it carries an epoch. */
const METHODS = rpcSchema.options.map((option) => {
  const shape = option.shape as Record<string, unknown> & { method: { value: string } };
  return { method: shape.method.value, epoch: "epoch" in shape };
});
/** The config writes, and what speaks for the owner's devices: refused until an owner is set up. */
const OWNER_ONLY = ["mcp-reconnect", "mcp-login", "mcp-login-complete", "mcp-edit", "group-policies", "group-policy-save", "group-policy-move",
  "settings", "setting-save", "restart", "push-register", "push-unregister", "presence", "takeover-accept", "takeover-finish", "decision-answer"];

/** A channel that answers every call with the name of what was called. */
function channel(ownerId: string | null, called: string[] = []): WebChannel {
  const events = { epoch: EPOCH, after: () => [] };
  return new Proxy({}, {
    get: (_target, name: string) => name === "events" ? events : name === "ownerId" ? ownerId
      : (..._args: unknown[]) => { called.push(name); return name; },
  }) as unknown as WebChannel;
}
/** The fields the handlers read, whatever the method: the schema is not what is under test. */
const input = (method: string, epoch?: string) => ({ method, ...(epoch ? { epoch } : {}), input: {}, device: {} }) as unknown as Rpc;
const refusal = (run: Promise<unknown>) => run.then(() => "answered", (err: { code?: string; message?: string }) => err.code ?? err.message);

describe("answerRpc", () => {
  it("hands a sub-session call on with what the client asked to be shown, and nothing it did not", async () => {
    const calls: unknown[][] = [];
    const recording = new Proxy({}, {
      get: (_target, name: string) => name === "events" ? { epoch: EPOCH, after: () => [] } : name === "ownerId" ? "owner"
        : (...args: unknown[]) => { calls.push([name, ...args]); return name; },
    }) as unknown as WebChannel;
    const ask = (more: Record<string, unknown>) => answerRpc(recording, {} as never, { method: "subsession", id: "s1", ...more } as unknown as Rpc);
    await ask({});
    await ask({ groups: true });
    await ask({ projects: true });
    await ask({ groups: true, projects: true });
    expect(calls).toEqual([["subsession", "s1", {}], ["subsession", "s1", { groups: true }], ["subsession", "s1", { projects: true }], ["subsession", "s1", { groups: true, projects: true }]]);
    await answerRpc(recording, {} as never, { method: "subsession-done", epoch: EPOCH, id: "s1", input: { report: 1 }, projects: true } as unknown as Rpc);
    expect(calls.at(-1)).toEqual(["markSubsessionDone", "s1", { report: 1 }, { projects: true }]);
    expect(rpcSchema.safeParse({ method: "subsessions", projects: true }).success).toBe(true);
    expect(rpcSchema.safeParse({ method: "subsessions", projects: false }).success).toBe(false);
  });

  it.each(METHODS.filter((m) => m.epoch))("refuses $method on another epoch, before anything is called", async ({ method }) => {
    const called: string[] = [];
    expect(await refusal(answerRpc(channel("owner", called), {} as never, input(method, OTHER)))).toBe("epoch_changed");
    expect(called).toEqual([]);
  });

  it.each(METHODS)("$method is refused with no owner set up only when it is an owner's", async ({ method, epoch }) => {
    const outcome = await refusal(answerRpc(channel(null), {} as never, input(method, epoch ? EPOCH : undefined)));
    expect(outcome).not.toMatch(/reading 'run'/);
    if (OWNER_ONLY.includes(method)) expect(outcome).toBe("owner_setup_required");
    else expect(outcome).not.toBe("owner_setup_required");
  });

  it.each(["mcp-reconnect", "mcp-login", "mcp-login-complete", "mcp-edit", "group-policies", "group-policy-save", "group-policy-move", "settings", "setting-save", "restart"])(
    "%s says the service is unavailable when the daemon did not wire it", async (method) => {
      const epoch = METHODS.find((m) => m.method === method)?.epoch;
      expect(await refusal(answerRpc(channel("owner"), {} as never, input(method, epoch ? EPOCH : undefined)))).toBe("service_unavailable");
    });

  it("answers each method from its own handler", async () => {
    const called: string[] = [];
    const ch = channel("owner", called);
    expect(await answerRpc(ch, {} as never, { method: "epoch" })).toBe(EPOCH);
    expect(await answerRpc(ch, {} as never, { method: "home" })).toBe("home");
    expect(await answerRpc(ch, {} as never, input("message", EPOCH))).toBe("receive");
    expect(await answerRpc(ch, {} as never, { method: "dismiss", epoch: EPOCH, requestId: OTHER })).toBe("resolveInterrupted");
    expect(await answerRpc(ch, {} as never, { method: "skills" })).toBe("none");
    expect(await answerRpc(ch, { skills: async () => null } as never, { method: "skills" })).toBeNull();
    expect(called).toEqual(["home", "receive", "resolveInterrupted"]);
  });

  it("a restart that cannot happen now is a refusal, not an answer", async () => {
    const run = (outcome: string) => refusal(answerRpc(channel("owner"), { restart: () => outcome } as never, { method: "restart", epoch: EPOCH }));
    expect(await Promise.all(["busy", "stopping", "failed"].map(run))).toEqual(["session_busy", "service_unavailable", "service_unavailable"]);
    expect(await answerRpc(channel("owner"), { restart: () => "restarting" } as never, { method: "restart", epoch: EPOCH })).toEqual({ outcome: "restarting" });
  });
});
