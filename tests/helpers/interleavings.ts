import { vi } from "vitest";
import { STEER_MERGED } from "../../src/agent/sdk-result.js";
import { replyTo, scriptedSdk } from "./scripted-sdk.js";
import { createTurnHarness, OWNER, type TurnHarness } from "./turn-harness.js";

/**
 * Systematic interleaving for the turn harness: a running turn whose script
 * holds at gates `g1`..`gN`, and concurrent actions, run in every order (the
 * gates released in their own order, each action placed anywhere among them),
 * or a reproducible seeded sample when there are too many. After each run the
 * invariants are checked and their violations returned as codes, so a test
 * can say which it allows (a known finding) and fail on any other.
 */

/** One step of a schedule: release gate `g<n>`, or perform an action. */
export type ScheduleStep<A> = { gate: number } | { action: A };

/** Every interleaving of `gates` releases (in order) with every permutation of `actions`: (N+M)!/N! schedules. */
export function allSchedules<A>(gates: number, actions: readonly A[]): Array<Array<ScheduleStep<A>>> {
  const out: Array<Array<ScheduleStep<A>>> = [];
  const walk = (prefix: Array<ScheduleStep<A>>, nextGate: number, left: readonly A[]): void => {
    if (nextGate > gates && left.length === 0) { out.push(prefix); return; }
    if (nextGate <= gates) walk([...prefix, { gate: nextGate }], nextGate + 1, left);
    left.forEach((a, i) => walk([...prefix, { action: a }], nextGate, [...left.slice(0, i), ...left.slice(i + 1)]));
  };
  walk([], 1, actions);
  return out;
}

/** A small seeded PRNG (mulberry32): the same seed gives the same sample on every machine. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** All schedules when there are at most `limit`, else `limit` of them drawn with `seed`. */
export function schedules<A>(gates: number, actions: readonly A[], limit: number, seed: number): Array<Array<ScheduleStep<A>>> {
  const all = allSchedules(gates, actions);
  if (all.length <= limit) return all;
  const random = prng(seed);
  for (let i = all.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [all[i], all[j]] = [all[j]!, all[i]!];
  }
  return all.slice(0, limit);
}

export type Action = "steer" | "steer2" | "webSteer" | "send" | "stop" | "rewind" | "new" | "crash" | "shutdown" | "retire";

/** The owner's turn every schedule runs against: four gates around two blocks and a tool round that takes steers in. */
export function heldScript(): import("./scripted-sdk.js").ScriptStep[] {
  return [
    { gate: "g1" }, { text: "a1" }, { gate: "g2" }, { tool: "Bash", id: "t1" }, { echo: true },
    { toolResult: "ok", id: "t1" }, { gate: "g3" }, { text: "a2" }, { gate: "g4" }, { result: "success" },
  ];
}

async function act(h: TurnHarness, action: Action): Promise<void> {
  switch (action) {
    case "steer": h.steer("s1"); break;
    case "steer2": h.steer("s2"); break;
    case "webSteer": h.steer("w1", { web: true }); break;
    case "send": h.send("p2"); break;
    case "stop": void h.manager.stopTurn(OWNER); break;
    case "rewind": void h.manager.suspendForRewind(OWNER).then((r) => r.release(), () => {}); break;
    case "new": h.manager.closeForNewSession(OWNER); break;
    case "crash": scriptedSdk.current(OWNER)?.crash(1); break;
    case "shutdown": void h.manager.stop(); break;
    case "retire": h.manager.retirePrompt(OWNER); break;
  }
}

/** Run one schedule from a fresh harness; the violations found, as codes (empty: every invariant held). */
export async function runSchedule(schedule: Array<ScheduleStep<Action>>): Promise<string[]> {
  scriptedSdk.reset();
  const h = createTurnHarness();
  const unhandled: unknown[] = [];
  const onRejection = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onRejection);
  try {
    scriptedSdk.script(heldScript());
    h.send("p1", { interactive: true });
    await h.settle();
    for (const step of schedule) {
      if ("gate" in step) scriptedSdk.gates.release(`g${step.gate}`);
      else await act(h, step.action);
      await h.settle();
    }
    for (let g = 1; g <= 4; g++) scriptedSdk.gates.release(`g${g}`);
    // Past every bounded wait: a stop the CLI did not take (5 s), a close's child wait (10 s).
    await vi.advanceTimersByTimeAsync(11_000);
    await h.settle();
    return await violations(h, schedule.some((s) => "action" in s && s.action === "shutdown"));
  } finally {
    process.off("unhandledRejection", onRejection);
    if (unhandled.length) throw new Error(`unhandled rejection: ${String(unhandled[0])}`);
  }
}

/** How many CLI turns took the message `text`. */
function turnsTaking(text: string): number {
  const uuids = scriptedSdk.inputsOn(OWNER).filter((i) => i.text === text).map((i) => i.uuid);
  return scriptedSdk.turnsOn(OWNER).filter((t) => uuids.some((u) => t.inputs.includes(u) || t.echoed.includes(u))).length;
}

/** The invariants checked after a run, as violation codes; `shutdown`: the manager was stopped, so no probe turn. */
export async function violations(h: TurnHarness, shutdown: boolean): Promise<string[]> {
  const found = new Set<string>();
  const add = (code: string) => { found.add(code); };
  for (const t of h.handles) {
    if (!t.outcome) { add(`pending:${t.prompt}`); continue; }
    if (new Set(t.shipped).size !== t.shipped.length) add(`twice:${t.prompt}`);
    if (t.outcome.kind === "resolved" && t.outcome.value.startsWith("re:") && !t.outcome.value.slice(3).split("\n").includes(t.prompt)) add(`foreign-reply:${t.prompt}`);
    if (t.steer && t.outcome.kind === "resolved" && t.outcome.value === STEER_MERGED && turnsTaking(t.prompt) === 0) add(`merged-untaken:${t.prompt}`);
    if (t.steer && turnsTaking(t.prompt) > 1) add("F2:steer-taken-twice");
    if (t.shutdownInterrupted && t.promptHandedOff === 0) add("F1:cut-short-before-hand-off");
  }
  const owners = new Map<string, string>();
  for (const t of h.handles) for (const b of t.shipped) {
    if (owners.has(b) && owners.get(b) !== t.id) add(`two-owners:${b}`);
    owners.set(b, t.id);
  }
  // Plain turns reach the CLI in the order they were dispatched.
  const firstTake = (prompt: string) => scriptedSdk.inputsOn(OWNER).findIndex((i) => i.text === prompt);
  const sends = h.handles.filter((t) => !t.steer).map((t) => firstTake(t.prompt)).filter((i) => i >= 0);
  if (sends.some((v, i) => i > 0 && v < sends[i - 1]!)) add("F4:order");
  if (scriptedSdk.maxConcurrentTurnsPerKey > 1) add("concurrent-turns");
  if (!shutdown) {
    const probe = h.send("probe");
    await h.settle();
    if (probe.outcome?.kind !== "resolved" || probe.outcome.value !== replyTo("probe")) add("unusable");
    if (vi.getTimerCount() > 0) add("timers-left");
  }
  return [...found].sort();
}

/** Every distinct violation set seen over the schedules, with how often and one schedule that shows it. */
export async function explore(list: Array<Array<ScheduleStep<Action>>>): Promise<Map<string, { count: number; example: Array<ScheduleStep<Action>> }>> {
  const seen = new Map<string, { count: number; example: Array<ScheduleStep<Action>> }>();
  for (const schedule of list) {
    for (const code of await runSchedule(schedule)) {
      const entry = seen.get(code) ?? { count: 0, example: schedule };
      entry.count++;
      seen.set(code, entry);
    }
  }
  return seen;
}

/** A schedule as one readable line, for a failure message. */
export function describeSchedule(schedule: Array<ScheduleStep<Action>>): string {
  return schedule.map((s) => ("gate" in s ? `g${s.gate}` : s.action)).join(" → ");
}
