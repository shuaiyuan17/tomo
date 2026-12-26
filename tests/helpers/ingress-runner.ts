import type { mockConfig } from "./agent-mocks.js";
import { checkIngress, factsOf, type RunFacts } from "./ingress-checker.js";
import { IngressHarness, pointLabel, type CrashPlan, type FaultKind, type FaultPlan, type Msg, type Point } from "./ingress-harness.js";

/**
 * Scenarios for the ingress harness, and the drivers that run one at every
 * point: a dry run records the points it reaches before recovery starts
 * (every world the scenario itself builds), then one run per point kills
 * the process there (`enumerateCrashes`) or fails that point
 * (`enumerateFaults`), each followed by the same recovery: restart if it
 * died, settle, a clean stop and start, settle, and the checker over the
 * whole trace. Every point is run, none sampled; `INGRESS_CRASH_DEPTH=2`
 * also kills the recovery process at each of its own points.
 */

export interface Step {
  label: string;
  /** A person's message: sent while the process is dead it waits with the provider for the next start. */
  send?: Msg;
  run?: (h: IngressHarness) => Promise<void> | void;
}

export interface Scenario {
  name: string;
  config?: Partial<typeof mockConfig>;
  /** Before the first process starts: scripts, armed gates. */
  setup?: (h: IngressHarness) => void;
  steps: Step[];
}

export const send = (m: Msg): Step => ({ label: `send ${m.id}`, send: m });
export const step = (label: string, run: (h: IngressHarness) => Promise<void> | void): Step => ({ label, run });
export const cleanRestart: Step = step("clean restart", async (h) => { await h.stop(); await h.boot(); });

export interface RunResult {
  violations: string[];
  /** Points reached before recovery began (the scenario's own worlds), in order. */
  points: Point[];
  facts: RunFacts;
  /** Where the plan killed or failed, if it did. */
  at?: string;
}

export interface RunPlan {
  crash?: CrashPlan[];
  fault?: FaultPlan;
  expected?: ReadonlyMap<string, string>;
}

/** One run of `s` under `plan`, then recovery, then the checks. */
export async function runScenario(s: Scenario, plan: RunPlan = {}): Promise<RunResult> {
  const h = new IngressHarness({ ...(s.config ? { config: s.config } : {}), ...plan });
  try {
    s.setup?.(h);
    await h.boot();
    for (const st of s.steps) {
      if (st.send) await h.send(st.send);
      else if (!h.dead) await st.run?.(h);
      await h.quiesce();
    }
    const points = [...h.points];
    // Recovery: a process that died restarts; then a clean stop and start, so
    // what a clean stop leaves for replay is answered too. A crash plan for a
    // later world may kill the recovery process: it restarts again.
    for (let i = 0; i < 4 && h.dead; i++) await h.boot();
    await h.quiesce();
    await h.stop();
    await h.boot();
    for (let i = 0; i < 4 && h.dead; i++) await h.boot();
    await h.quiesce();
    const facts = factsOf(h);
    const violations = checkIngress(facts, { final: true });
    await h.stop();
    const kill = h.trace.find((e) => e.type === "kill");
    const fault = h.trace.find((e) => e.type === "fault");
    const at = kill?.type === "kill" ? kill.at : fault?.type === "fault" ? fault.point : undefined;
    return { violations, points, facts, ...(at ? { at } : {}) };
  } finally {
    h.dispose();
  }
}

/** Codes seen across runs, each with the plan points that produced it. */
export type Tally = Map<string, string[]>;

function tally(into: Tally, codes: readonly string[], where: string): void {
  for (const code of codes) into.set(code, [...(into.get(code) ?? []), where]);
}

function expectedUpTo(points: readonly Point[], upTo: number): Map<string, string> {
  return new Map(points.slice(0, upTo + 1).map((p) => [`${p.world}#${p.index}`, pointLabel(p)]));
}

const depth = (): number => Number(process.env.INGRESS_CRASH_DEPTH ?? "1");

/**
 * Kill the process before each point the scenario reaches (every one), and
 * check each recovery. `none` holds the dry run's own codes.
 */
export async function enumerateCrashes(s: Scenario): Promise<{ points: string[]; tally: Tally; runs: number }> {
  const dry = await runScenario(s);
  const result: Tally = new Map();
  tally(result, dry.violations, "none");
  let runs = 1;
  for (let g = 0; g < dry.points.length; g++) {
    const p = dry.points[g]!;
    const crash: CrashPlan = { world: p.world, at: p.index };
    const r = await runScenario(s, { crash: [crash], expected: expectedUpTo(dry.points, g) });
    runs++;
    tally(result, r.violations, pointLabel(p));
    if (depth() < 2) continue;
    // Then kill the recovery process too, at each point it reaches before it settles.
    const recovery = p.world + 1;
    const second = await recoveryPoints(s, crash, recovery);
    for (const q of second) {
      const r2 = await runScenario(s, { crash: [crash, { world: recovery, at: q.index }] });
      runs++;
      tally(result, r2.violations, `${pointLabel(p)} then ${pointLabel(q)}`);
    }
  }
  return { points: dry.points.map(pointLabel), tally: result, runs };
}

async function recoveryPoints(s: Scenario, crash: CrashPlan, world: number): Promise<Point[]> {
  const h = new IngressHarness({ ...(s.config ? { config: s.config } : {}), crash: [crash] });
  try {
    s.setup?.(h);
    await h.boot();
    for (const st of s.steps) {
      if (st.send) await h.send(st.send);
      else if (!h.dead) await st.run?.(h);
      await h.quiesce();
    }
    if (h.dead) await h.boot();
    await h.quiesce();
    await h.stop();
    return h.points.filter((p) => p.world === world);
  } finally {
    h.dispose();
  }
}

/** Fail each point the scenario reaches, once per kind, and check that the process recovers from it. */
export async function enumerateFaults(s: Scenario, kinds: readonly FaultKind[] = ["ioerr"]): Promise<{ points: string[]; tally: Tally; runs: number }> {
  const dry = await runScenario(s);
  const result: Tally = new Map();
  tally(result, dry.violations, "none");
  let runs = 1;
  for (const p of dry.points) {
    for (const kind of p.kind.startsWith("inbox.") ? kinds : kinds.slice(0, 1)) {
      const r = await runScenario(s, { fault: { world: p.world, at: p.index, kind } });
      runs++;
      tally(result, r.violations, `${pointLabel(p)}!${kind}`);
    }
  }
  return { points: dry.points.map(pointLabel), tally: result, runs };
}

/** The tally as readable lines, for a failure message. */
export function describeTally(t: Tally, limit = 3): string {
  return [...t].map(([code, where]) => `${code} ×${where.length}: ${where.slice(0, limit).join(" | ")}`).join("\n");
}

/**
 * Every code in `t` must be one `allowed` names (exactly, or as a prefix
 * ending in ":"), and every allowed code that is a finding must be seen.
 */
export function unexpected(t: Tally, allowed: readonly string[]): string[] {
  return [...t.keys()].filter((code) => !allowed.some((a) => code === a || (a.endsWith(":") && code.startsWith(a))));
}

/**
 * The message on an assertion that pins a finding's current behaviour
 * (docs/ingress-recovery-invariants.md "Findings"): when a fix makes it
 * fail, it says what to do.
 */
export function pinnedIngress(finding: string): string {
  return `${finding} (current behaviour, docs/ingress-recovery-invariants.md "Findings"): fixed? update the doc and flip this test`;
}

/** Fake timers as every ingress test runs them: time moves only when a test moves it. */
export const INGRESS_FAKE_TIMERS = { toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] } as const;

/** Run `fn` on a fresh harness and dispose of it whatever happens. */
export async function withHarness<T>(opts: ConstructorParameters<typeof IngressHarness>[0], fn: (h: IngressHarness) => Promise<T>): Promise<T> {
  const h = new IngressHarness(opts);
  try {
    return await fn(h);
  } finally {
    h.dispose();
  }
}
