import { vi } from "vitest";
import { replyTo, scriptedSdk } from "./scripted-sdk.js";
import { checkTrace, createTurnHarness, freshSessionsDir, OWNER, type TurnHarness } from "./turn-harness.js";
import { SHUTDOWN_NOT_PROCESSED } from "../../src/agent/block-transcript.js";
import { STEER_MERGED } from "../../src/agent/sdk-result.js";

/**
 * Systematic interleaving for the turn harness: a running turn held at seven
 * gates (`GATES`: the CLI's pull of the prompt, four script gates, the first
 * block's delivery, the context read after the result) and concurrent
 * actions, run in every order (the gates released in their own order, each
 * action placed anywhere among them), or a reproducible seeded sample when
 * there are too many. After each run the invariants are checked
 * (`checkTrace`) and their violations returned as codes, so a test can say
 * which it allows (a known finding, by its exact code) and fail on any other;
 * beside them, `shape:` codes say which edge states the schedule reached.
 */

/** The gates every schedule releases, in this order. */
export const GATES = ["sdk.pull", "g1", "sink.block", "g2", "g3", "g4", "sdk.contextUsage"] as const;

/** One step of a schedule: release `GATES[gate - 1]`, or perform an action. */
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

export type Action = "steer" | "steer2" | "webSteer" | "send" | "stop" | "stop2" | "stopHeld" | "cancelBack" | "answer" | "refuse" | "rewind" | "new" | "crash" | "shutdown" | "retire" | "cliTurn";

/** Actions that answer an interrupt: a schedule with one holds every interrupt at `sdk.interrupt` until it. */
const ANSWERS: readonly Action[] = ["answer", "refuse"];

/**
 * A turn the CLI starts itself (a background task's report): one block, then
 * held at `cli` until the schedule ends, then another and its result. Its
 * blocks belong to no request (B2): the harness's unowned-turn target takes them.
 */
const CLI_TURN: import("./scripted-sdk.js").ScriptStep[] = [
  { text: "report1" }, { gate: "cli" }, { text: "report2" }, { result: "success", uuids: "none", origin: { kind: "task-notification", runId: "r1" } },
];

/**
 * How the CLI echoes the steers it folds in at the tool round: as sent, not
 * at all (a lost replay frame), or with other text (F7: the CLI's `started`
 * and the result still name them).
 */
type EchoVariant = "as-sent" | "silent" | "reworded";

/** The owner's turn every schedule runs against: four script gates around two blocks and a tool round that takes steers in. */
function heldScript(echo: EchoVariant): import("./scripted-sdk.js").ScriptStep[] {
  const step = echo === "silent" ? { echo: true as const, silent: true as const } : echo === "reworded" ? { echo: true as const, text: "reworded" } : { echo: true as const };
  return [
    { gate: "g1" }, { text: "a1" }, { gate: "g2" }, { tool: "Bash", id: "t1" }, step,
    { toolResult: "ok", id: "t1" }, { gate: "g3" }, { text: "a2" }, { gate: "g4" }, { result: "success" },
  ];
}

async function act(h: TurnHarness, action: Action): Promise<void> {
  switch (action) {
    case "steer": h.steer("s1"); break;
    case "steer2": h.steer("s2"); break;
    case "webSteer": h.steer("w1", { web: true }); break;
    case "send": h.send("p2"); break;
    case "stop": void h.stop(OWNER); break;
    // A second Stop, overlapping the first: each counts on its own (P2).
    case "stop2": void h.stop(OWNER); break;
    // A Stop whose cancel the CLI is slow to answer: every cancel from here is held at `sdk.cancel` until `cancelBack`,
    // so this Stop sends no interrupt meanwhile (its slot is not set) while others are answered.
    case "stopHeld": scriptedSdk.gates.arm("sdk.cancel"); void h.stop(OWNER); break;
    case "cancelBack": scriptedSdk.gates.release("sdk.cancel"); break;
    // The CLI answers every interrupt held at `sdk.interrupt`.
    case "answer": scriptedSdk.gates.release("sdk.interrupt"); break;
    // The CLI refuses the oldest interrupt held; the others stay held.
    case "refuse": scriptedSdk.answerOneInterrupt("reject"); break;
    case "rewind": void h.manager.suspendForRewind(OWNER).then((r) => r.release(), () => {}); break;
    case "new": h.manager.closeForNewSession(OWNER); break;
    case "crash": scriptedSdk.current(OWNER)?.crash(1); break;
    case "shutdown": void h.manager.stop(); break;
    case "retire": h.manager.retirePrompt(OWNER); break;
    // Ignored by the CLI while a turn runs: it starts only on an idle CLI. And
    // only on one that ran a turn of ours: the background task it reports was
    // started by one, and dies with its CLI.
    case "cliTurn": {
      const cli = scriptedSdk.current(OWNER);
      if (cli && cli.turns.length > 0) cli.cliTurn(CLI_TURN);
      break;
    }
  }
}

/** Run one schedule from a fresh harness; the violations found, as codes (empty: every invariant held). */
/** A scenario's setting: how the CLI echoes folds, and whether the key has an unowned-turn target even with no turn the CLI starts itself. */
export interface ScenarioOptions { echo?: EchoVariant; unowned?: boolean }

async function runSchedule(schedule: Array<ScheduleStep<Action>>, options: ScenarioOptions): Promise<string[]> {
  const withCliTurn = options.unowned === true || schedule.some((s) => "action" in s && s.action === "cliTurn");
  scriptedSdk.reset();
  // Its own sessions dir, removed as it ends: thousands of schedules' files
  // left for the test's afterEach would outlast that hook's timeout.
  const dropSessionsDir = freshSessionsDir();
  // With a turn the CLI starts itself, an unowned-turn target, as the owner's DM has: that turn has the session meanwhile.
  // Asked for, it also catches a turn of ours whose blocks go there (B2).
  const h = createTurnHarness({ unowned: withCliTurn });
  const unhandled: unknown[] = [];
  const onRejection = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onRejection);
  try {
    for (const g of GATES) scriptedSdk.gates.arm(g);
    if (schedule.some((s) => "action" in s && ANSWERS.includes(s.action))) scriptedSdk.gates.arm("sdk.interrupt");
    // Keyed: a turn rewound before the pull leaves no script for the probe to take.
    scriptedSdk.scriptFor("p1", heldScript(options.echo ?? "as-sent"));
    h.send("p1", { interactive: true });
    await h.settle();
    for (const step of schedule) {
      if ("gate" in step) scriptedSdk.gates.release(GATES[step.gate - 1]!);
      else await act(h, step.action);
      await h.settle();
    }
    for (const g of GATES) scriptedSdk.gates.release(g);
    scriptedSdk.gates.release("cli");
    scriptedSdk.gates.release("sdk.cancel");
    scriptedSdk.gates.release("sdk.interrupt");
    await h.settle();
    // Past every bounded wait: a stop the CLI did not take (5 s), a close's child wait (10 s).
    await vi.advanceTimersByTimeAsync(11_000);
    await h.settle();
    const codes = [...shapes(h), ...await violations(h, schedule.some((s) => "action" in s && s.action === "shutdown"))];
    return unhandled.length ? [...codes, `unhandled-rejection:${String(unhandled[0])}`] : codes;
  } finally {
    process.off("unhandledRejection", onRejection);
    dropSessionsDir();
  }
}

/**
 * The edge states a schedule reached, as `shape:` codes (no violation), so a
 * scenario can show it still reaches the states a fixed finding was about:
 * a turn refused by shutdown before any CLI took its prompt, a steer folded
 * into another request's turn that then died, answered by a turn of its own
 * (R3), a Stop pressed before the pull or after the result, a Stop that
 * cancelled a message in the CLI's queue or whose cancel the CLI refused (P1),
 * a message that waited in the CLI's queue behind a turn the CLI started
 * itself (B2, F9), a Stop whose CLI died before answering it, which ended its
 * turn stopped (P2).
 */
function shapes(h: TurnHarness): string[] {
  const found: string[] = [];
  for (const t of h.handles) {
    if (scriptedSdk.inputsOn(t.key).some((i) => i.text === t.prompt && i.behindCliTurn)) found.push(`shape:behind-cli-turn:${t.id}`);
    if (t.outcome?.kind === "resolved" && t.outcome.value === SHUTDOWN_NOT_PROCESSED && t.promptHandedOff === 0) found.push(`shape:refused-untaken:${t.id}`);
    if (t.steer && t.folded && t.outcome?.kind === "resolved" && t.outcome.value !== STEER_MERGED && t.outcome.value !== SHUTDOWN_NOT_PROCESSED) found.push(`shape:folded-steer-rerun:${t.id}`);
  }
  for (const s of h.stops) {
    if (s.target && s.beforePull) found.push(`shape:stop-before-pull:${s.target}`);
    if (s.target && s.afterResult) found.push(`shape:stop-after-result:${s.target}`);
    if (s.target && s.cancelAsked && s.interruptedTurn === undefined && s.ok) found.push(`shape:stop-cancelled-queued:${s.target}`);
    if (s.target && s.cancelAsked && s.interruptedTurn !== undefined) found.push(`shape:stop-cancel-refused:${s.target}`);
    if (s.target && s.lost && s.ok) found.push(`shape:stop-outlived:${s.target}`);
  }
  return found;
}

/** The trace's violations, then (unless the manager was stopped) a probe turn that must run and answer for itself, with no timer left. */
export async function violations(h: TurnHarness, shutdown: boolean): Promise<string[]> {
  const found = new Set(checkTrace(h));
  if (!shutdown) {
    const probe = h.send("probe");
    await h.settle();
    if (probe.outcome?.kind !== "resolved" || probe.outcome.value !== replyTo("probe")) found.add("unusable");
    if (vi.getTimerCount() > 0) found.add("timers-left");
  }
  return [...found].sort();
}

/** Every distinct violation set seen over the schedules, with how often and one schedule that shows it. */
/**
 * The scenario whose schedule loop is running. A loop a test timeout cut off
 * is not cancelled by vitest: it would go on driving the shared scripted SDK
 * and the fake clock under the next scenario, which would then report
 * violations it did not cause.
 */
let liveLoop: string | undefined;

/**
 * Runs every schedule of `list` and tallies the codes. Stops between
 * schedules once `run.signal` fires (the test timed out), and refuses to
 * start while another scenario's loop is still running.
 */
export async function explore(
  list: Array<Array<ScheduleStep<Action>>>,
  run: { name: string; signal: AbortSignal },
  options: ScenarioOptions = {},
): Promise<Map<string, { count: number; example: Array<ScheduleStep<Action>> }>> {
  if (liveLoop !== undefined) throw new Error(`previous interleaving loop still live: "${liveLoop}" (it timed out); "${run.name}" did not run`);
  liveLoop = run.name;
  const seen = new Map<string, { count: number; example: Array<ScheduleStep<Action>> }>();
  try {
    for (const schedule of list) {
      if (run.signal.aborted) break;
      for (const code of await runSchedule(schedule, options)) {
        const entry = seen.get(code) ?? { count: 0, example: schedule };
        entry.count++;
        seen.set(code, entry);
      }
    }
  } finally {
    liveLoop = undefined;
  }
  return seen;
}

/** A schedule as one readable line, for a failure message. */
export function describeSchedule(schedule: Array<ScheduleStep<Action>>): string {
  return schedule.map((s) => ("gate" in s ? GATES[s.gate - 1] : s.action)).join(" → ");
}
