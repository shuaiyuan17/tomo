import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { withHarness, pinnedIngress, describeTally, INGRESS_FAKE_TIMERS } = await import("./helpers/ingress-runner.js");
const H = await import("./helpers/ingress-harness.js");
const { checkIngress, factsOf } = await import("./helpers/ingress-checker.js");
const { scriptedSdk } = await import("./helpers/scripted-sdk.js");
const { heldTurn } = await import("./helpers/ingress-scenarios.js");

beforeEach(() => { vi.useFakeTimers(INGRESS_FAKE_TIMERS); });
afterEach(() => { vi.useRealTimers(); });
const { allSchedules } = await import("./helpers/interleavings.js");

/**
 * Concurrency on the ingress path, enumerated: the owner's first message is
 * held mid-turn (a tool round behind gate g1), and every interleaving of
 * releasing it with a set of actions is run (`allSchedules`), then recovered
 * and checked like a crash run. The codes seen are pinned per action set.
 */

type Act = "msg2" | "msgB" | "startStop" | "kill" | "redeliver" | "cron" | "newSession" | "stopTurn" | "rewind";

const ACTS: Record<Act, (h: InstanceType<typeof H.IngressHarness>) => Promise<void> | void> = {
  msg2: (h) => h.send(H.ownerMsg("m2", "mike two")),
  msgB: (h) => h.send(H.groupMsg("mb", "mike group")),
  startStop: (h) => { h.startStop(); },
  kill: (h) => { h.kill("schedule"); },
  redeliver: (h) => h.redeliver("imessage"),
  cron: (h) => { h.cron(H.OWNER_KEY, "CRON tick"); },
  newSession: (h) => { h.newSession(); },
  stopTurn: (h) => { h.stopTurn(H.OWNER_KEY); },
  rewind: (h) => { h.rewind(); },
};

async function runOne(schedule: ReturnType<typeof allSchedules<Act>>[number]): Promise<string[]> {
  return withHarness({}, async (h) => {
    scriptedSdk.script(heldTurn("g1"));
    await h.boot();
    await h.send(H.ownerMsg("m1", "mike one"));
    for (const st of schedule) {
      if ("gate" in st) scriptedSdk.gates.release("g1");
      else if (!h.dead) await ACTS[st.action](h);
      else if (st.action === "msg2" || st.action === "msgB") await ACTS[st.action](h);
      await h.quiesce();
    }
    if (!h.dead) scriptedSdk.gates.release("g1");
    await h.quiesce();
    for (let i = 0; i < 3 && h.dead; i++) await h.boot();
    await h.stop();
    await h.boot();
    const codes = checkIngress(factsOf(h), { final: true });
    await h.stop();
    return codes;
  });
}

const sets: Array<{ acts: Act[]; codes: Record<string, string> }> = [
  { acts: ["msg2", "msgB", "startStop"], codes: { "waiting:m1": "F3", "waiting:m2": "F3" } },
  { acts: ["msg2", "kill", "redeliver"], codes: { "waiting:m1": "F3", "waiting:m2": "F3" } },
  { acts: ["msg2", "cron", "newSession"], codes: {} },
  { acts: ["msg2", "rewind", "kill"], codes: { "waiting:m1": "F3", "waiting:m2": "F3" } },
  { acts: ["msg2", "stopTurn", "startStop"], codes: { "waiting:m1": "F3", "waiting:m2": "F3" } },
];

describe("interleavings around a held turn", () => {
  for (const { acts, codes } of sets) {
    it(acts.join(", "), async () => {
      const list = allSchedules<Act>(1, acts);
      const tally = new Map<string, string[]>();
      for (const schedule of list) {
        const label = schedule.map((s) => ("gate" in s ? "g1" : s.action)).join(">");
        for (const code of await runOne(schedule)) tally.set(code, [...(tally.get(code) ?? []), label]);
      }
      const findings = [...new Set(Object.values(codes))].join(", ") || "none";
      expect([...tally.keys()].sort(), `${pinnedIngress(findings)}\n${describeTally(tally, 4)}`).toEqual(Object.keys(codes).sort());
    }, 60_000);
  }
});
