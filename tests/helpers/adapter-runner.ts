import { mockConfig } from "./agent-mocks.js";
import { checkIngress } from "./ingress-checker.js";
import { JourneyHarness, adapterFaultOf, adapterPointLabel, type AdapterPoint, type PointAction, type PointPlan } from "./channel-journey-harness.js";

/**
 * Kills and faults INSIDE the channel adapters (docs/channel-journeys.md,
 * "Adapter points"): the journeys' world (the real Telegram and iMessage
 * channels, the real Agent, the fake Bot API and the fake chat.db and imsg),
 * driven the way the ingress harness drives its own points
 * (tests/helpers/ingress-runner.ts). A dry run records every adapter point
 * the scenario reaches; then one run per point kills the process just
 * before it (and, for a transport call, once more just after the provider
 * carried it out), and one run per point a fault applies to fails it. Each
 * run then recovers the same way (restart if dead, time for back-offs and
 * retries, a clean stop and start) and is checked: the ingress checker's
 * codes over the whole run, plus the adapter's own (`adapterCodes`). Every
 * point is run, none sampled; `ADAPTER_CRASH_DEPTH=2` also kills the
 * recovery process at each adapter point it reaches.
 */

export interface AdapterScenario {
  name: string;
  config?: Partial<typeof mockConfig>;
  /**
   * What people do, on the booted first process. It goes on while the process
   * is dead (people still write); each step settles itself. A scenario that
   * starts the process again does it with `boot`, which records a start that
   * failed as the runner's own boots do.
   */
  run: (h: JourneyHarness, boot: () => Promise<void>) => Promise<void>;
  /** Enumerate only the points of this world and later ones (earlier worlds repeat another scenario's); `ADAPTER_CRASH_DEPTH=2` enumerates them all. */
  fromWorld?: number;
}

interface RunResult {
  codes: string[];
  /** Points the scenario's own worlds reached, before recovery. */
  points: AdapterPoint[];
}

/** Time the recovered process is given before the clean restart: Telegram's and imsg's back-offs, imsg's give-up window (5 minutes), Telegram's identity retry. */
const RECOVERY_MS = 8 * 60_000;
const RECOVERY_STEP_MS = 120_000;

/**
 * The adapter's own invariants over one run, besides the ingress checker's:
 * - `acked-unheld:<id>`: when the process died, Telegram had been told it may
 *   forget the update, or the imsg cursor on disk was at or past the row, and
 *   the inbox did not hold the message;
 * - `cursor-back:w<n>`: the imsg cursor on disk moved back (it may only stay or grow);
 * - `start-failed:w<n>`: a start failed although a channel's provider only
 *   misbehaved (a channel that cannot reach its provider retries, the others run).
 * `runAdapterScenario` adds `needs-restart:<id>`: still unanswered after the
 * recovered process ran for minutes, answered only after the clean restart.
 */
export function adapterCodes(h: JourneyHarness, startFailures: readonly number[]): string[] {
  const out = new Set<string>();
  for (const a of h.ackedUnheld) for (const id of a.ids) out.add(`acked-unheld:${id}`);
  let last: number | undefined;
  for (const s of h.cursorSeen) {
    if (s.cursor === undefined) continue;
    if (last !== undefined && s.cursor < last) out.add(`cursor-back:w${s.world}`);
    last = s.cursor;
  }
  for (const w of startFailures) out.add(`start-failed:w${w}`);
  return [...out];
}

/** Boot, recording a start that failed (the process is then dead, as a daemon whose start threw exits). */
export async function bootOrFail(h: JourneyHarness, failures: number[], opts: { untilStarted?: boolean } = {}): Promise<void> {
  try {
    await h.boot(opts);
  } catch (err) {
    const w = h.worlds.at(-1);
    if (!w) throw err;
    failures.push(w.n);
    h.kill(`start failed: ${String((err as Error)?.message ?? err).slice(0, 60)}`);
  }
}

/**
 * Recovery, as every run gets it: restart if dead, time passes, a clean stop
 * and start. Returns the messages still not accounted for before that clean
 * restart (the ingress checker's `lost:` and `waiting:` then): a message
 * the running process should have answered by itself.
 */
async function recover(h: JourneyHarness, failures: number[]): Promise<string[]> {
  for (let i = 0; i < 4 && !h.current.alive; i++) await bootOrFail(h, failures, { untilStarted: true });
  for (let t = 0; t < RECOVERY_MS && h.current.alive; t += RECOVERY_STEP_MS) await h.advance(RECOVERY_STEP_MS);
  for (let i = 0; i < 4 && !h.current.alive; i++) await bootOrFail(h, failures, { untilStarted: true });
  const unanswered = checkIngress(h.facts()).filter((c) => c.startsWith("lost:") || c.startsWith("waiting:")).map((c) => c.slice(c.indexOf(":") + 1));
  await h.stop();
  await bootOrFail(h, failures, { untilStarted: true });
  for (let i = 0; i < 4 && !h.current.alive; i++) await bootOrFail(h, failures, { untilStarted: true });
  await h.advance(RECOVERY_STEP_MS);
  return unanswered;
}

/**
 * A Mac's chat.db is never empty: an old row from someone else, before the
 * first start. Without it the first subscribe's floor is 0, which is never
 * persisted, and a start killed before any row arrives would read a message
 * sent meanwhile as history (an artefact of an empty fake, not a defect).
 */
export function seedHistory(h: JourneyHarness): void {
  h.chatDb.insert({ chatGuid: "any;-;+15557770000", sender: "+15557770000", senderName: "Old friend", text: "a message from long ago", service: "iMessage" });
}

/** One run of `s` with `plans` (at most one per world), then recovery, then the checks. */
async function runAdapterScenario(s: AdapterScenario, plans: PointPlan[] = [], dryPoints?: readonly AdapterPoint[]): Promise<RunResult> {
  const h = new JourneyHarness(s.config ? { config: s.config } : {});
  const failures: number[] = [];
  try {
    h.recordPoints = true;
    h.slowHandover = true;
    h.plans = plans;
    seedHistory(h);
    await bootOrFail(h, failures, { untilStarted: true });
    await s.run(h, () => bootOrFail(h, failures, { untilStarted: true }));
    const points = [...h.points];
    const unanswered = await recover(h, failures);
    const final = checkIngress(h.facts(), { final: true });
    const codes = new Set([...final, ...adapterCodes(h, failures)]);
    // Answered only once a restart came: the running process left it waiting.
    for (const id of unanswered) if (!final.includes(`lost:${id}`) && !final.includes(`waiting:${id}`)) codes.add(`needs-restart:${id}`);
    // The run reached its points as the dry run did, up to where it acted.
    for (const plan of plans) {
      const expected = dryPoints?.filter((p) => p.world === plan.world && p.index <= plan.index).map(adapterPointLabel) ?? [];
      const got = h.points.filter((p) => p.world === plan.world && p.index <= plan.index).map(adapterPointLabel);
      if (dryPoints && expected.join("|") !== got.join("|")) codes.add(`nondeterministic:${expected.at(-1) ?? "?"}`);
    }
    await h.stop();
    return { codes: [...codes].sort(), points };
  } catch (err) {
    throw inRun(s, plans, [...(dryPoints ?? []), ...h.points], err);
  } finally {
    h.dispose();
  }
}

/** The plans as their runs are labelled in the tally (`w1#5:tg.download(download)+landed then w2#3:…`), from the points seen. */
function plansLabel(plans: readonly PointPlan[], seen: readonly AdapterPoint[]): string {
  return plans.map((plan) => {
    const p = seen.find((q) => q.world === plan.world && q.index === plan.index);
    return p ? planLabel(p, plan.action) : `w${plan.world}#${plan.index}${plan.action === "kill" ? "" : plan.action === "landed" ? "+landed" : "!fault"}`;
  }).join(" then ");
}

/** An error from inside one run, naming the scenario and the run's points, so a red night says which run without a rerun. */
function inRun(s: AdapterScenario, plans: readonly PointPlan[], seen: readonly AdapterPoint[], err: unknown, during = ""): Error {
  const where = plans.length === 0 ? "the dry run" : `the run ${plansLabel(plans, seen)}`;
  return new Error(`${s.name}, ${where}${during}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
}

/** Codes seen across runs, each with the runs that produced it. */
export type AdapterTally = Map<string, string[]>;

function tally(into: AdapterTally, codes: readonly string[], where: string): void {
  for (const code of codes) into.set(code, [...(into.get(code) ?? []), where]);
}

/** The actions a point is run with: a kill before it; for a transport call, a kill after the provider carried it out too. */
function killsAt(p: AdapterPoint): PointAction[] {
  return p.kind === "tg.call" || p.kind === "im.call" || p.kind === "tg.download" ? ["kill", "landed"] : ["kill"];
}

const depth = (): number => Number(process.env.ADAPTER_CRASH_DEPTH ?? "1");

/** The run's label: the point and what was done there. */
const planLabel = (p: AdapterPoint, action: PointAction): string => `${adapterPointLabel(p)}${action === "kill" ? "" : action === "landed" ? "+landed" : "!fault"}`;

/**
 * Kill at every point the scenario reaches (before it, and for a transport
 * call after it too), and fail every point a fault applies to; check each
 * recovery. `none` holds the dry run's own codes.
 */
export async function enumerateAdapterPoints(s: AdapterScenario): Promise<{ points: string[]; tally: AdapterTally; runs: number }> {
  const dry = await runAdapterScenario(s);
  const result: AdapterTally = new Map();
  tally(result, dry.codes, "none");
  let runs = 1;
  const from = depth() >= 2 ? 1 : s.fromWorld ?? 1;
  for (const p of dry.points.filter((q) => q.world >= from)) {
    const actions: PointAction[] = [...killsAt(p), ...(adapterFaultOf(p) ? ["fault" as const] : [])];
    for (const action of actions) {
      const plan = { world: p.world, index: p.index, action };
      const r = await runAdapterScenario(s, [plan], dry.points);
      runs++;
      tally(result, r.codes, planLabel(p, action));
      if (depth() < 2 || action === "fault") continue;
      // Then kill the recovery process too, at each adapter point it reaches.
      const recovery = await recoveryPoints(s, plan);
      for (const q of recovery) {
        const r2 = await runAdapterScenario(s, [plan, { world: q.world, index: q.index, action: "kill" }], [...dry.points, ...recovery]);
        runs++;
        tally(result, r2.codes, `${planLabel(p, action)} then ${planLabel(q, "kill")}`);
      }
    }
  }
  return { points: dry.points.filter((q) => q.world >= from).map(adapterPointLabel), tally: result, runs };
}

/** The points the first recovery world reaches after `plan` killed the process. */
async function recoveryPoints(s: AdapterScenario, plan: PointPlan): Promise<AdapterPoint[]> {
  const h = new JourneyHarness(s.config ? { config: s.config } : {});
  const failures: number[] = [];
  try {
    h.recordPoints = true;
    h.slowHandover = true;
    h.plans = [plan];
    seedHistory(h);
    await bootOrFail(h, failures, { untilStarted: true });
    await s.run(h, () => bootOrFail(h, failures, { untilStarted: true }));
    const recovery = (h.worlds.at(-1)?.n ?? 0) + 1;
    await recover(h, failures);
    return h.points.filter((p) => p.world === recovery);
  } catch (err) {
    throw inRun(s, [plan], h.points, err, ", finding its recovery's points");
  } finally {
    h.dispose();
  }
}

/** The tally as readable lines, for a failure message. */
export function describeAdapterTally(t: AdapterTally, limit = 3): string {
  return [...t].map(([code, where]) => `${code} ×${where.length}: ${where.slice(0, limit).join(" | ")}`).join("\n");
}
