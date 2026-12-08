import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSupervisor, type SupervisorRuntime } from "../src/web/supervisor.js";
import { WebChannel } from "../src/channels/web.js";

// The watchdog on a fake clock with fake children: no real process, so the
// timings below are exact and the suite costs nothing under machine load.

const BEAT = 1_000;
const token = "tomo_web_" + "a".repeat(64);
const owner = { name: "owner", telegram: ["test-owner"], imessage: [] as string[] };

/** A stand-in for the forked web process. It answers pings while `answering`. */
class FakeChild extends EventEmitter {
  pid = 4242;
  connected = true;
  exitCode: number | null = null;
  killed: string[] = [];
  answering = true;
  /** Delay before each pong; models a child that is slow but alive. Below 0: at once, before the tick's setImmediate. */
  pongDelayMs = 0;
  /** Delay before "ready" after init; null never sends it. */
  readyAfterMs: number | null = 0;
  /** Delay between a kill and the "exit" event. */
  exitDelayMs = 0;
  pings = 0;
  /** A pong that is already waiting when the next tick runs: emitted as that
   *  tick pings, i.e. after the tick's checks and before its setImmediate,
   *  the way a real queued IPC message is read in the poll phase in between. */
  queuedPong = false;
  send(value: { type: string }, callback?: (err: Error | null) => void): boolean {
    callback?.(null);
    if (value.type === "init" && this.readyAfterMs !== null) {
      setTimeout(() => this.emit("message", { type: "ready", port: 9465, accessToken: token }), this.readyAfterMs);
    }
    if (value.type === "ping") {
      this.pings++;
      if (this.queuedPong) { this.queuedPong = false; this.emit("message", { type: "pong" }); }
      if (this.answering && this.pongDelayMs < 0) this.emit("message", { type: "pong" });
      else if (this.answering) setTimeout(() => { if (this.answering) this.emit("message", { type: "pong" }); }, this.pongDelayMs);
    }
    return true;
  }
  kill(signal: string): boolean {
    this.killed.push(signal);
    if (this.exitCode === null) { this.exitCode = 1; this.connected = false; setTimeout(() => this.emit("exit", 1, signal), this.exitDelayMs); }
    return true;
  }
}

let root: string;
let channel: WebChannel;
let supervisor: WebSupervisor;
let children: FakeChild[];
let load: number;
let diagnostic: Array<[string, string | undefined]>;
let configure: (child: FakeChild) => void;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-11-29T08:00:00Z") });
  root = mkdtempSync(join(tmpdir(), "tomo-web-watchdog-"));
  channel = new WebChannel(owner);
  children = []; load = 0.5; diagnostic = []; configure = () => {};
});
afterEach(async () => {
  const stopping = supervisor?.stop();
  await vi.runOnlyPendingTimersAsync();
  await stopping;
  vi.useRealTimers();
  await channel.stop();
  rmSync(root, { recursive: true, force: true });
});

function make(runtime: SupervisorRuntime = {}): WebSupervisor {
  supervisor = new WebSupervisor(channel, {
    tomoHome: root, owner, sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), port: 0,
    diagnostic: (text, level) => diagnostic.push([text, level]),
  }, {
    heartbeatMs: BEAT, startupMs: 3_000, childPath: "/fake/child.js",
    now: () => Date.now(), loadPerCpu: () => load,
    fork: () => { const child = new FakeChild(); configure(child); children.push(child); return child as unknown as ChildProcess; },
    ...runtime,
  });
  return supervisor;
}
async function startRunning(): Promise<FakeChild> {
  const started = make().start();
  await advance(0);
  await started;
  expect(supervisor.status().state).toBe("running");
  return children[0];
}
/** Advance fake time, then 1 ms more: a kill is confirmed on setImmediate, which
 *  the fake clock runs only once time moves past the tick that queued it. */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await vi.advanceTimersByTimeAsync(1);
}
const texts = () => diagnostic.map(([text]) => text);
/** The first `failures` children exit (code 1) at once, before any "ready", as a child that crashes on start does; later ones serve. */
function failFirst(failures: number): (child: FakeChild) => void {
  return (child) => {
    // Called before the fork is recorded: `children` holds the earlier ones.
    if (children.length >= failures) return;
    child.readyAfterMs = null;
    setTimeout(() => { child.exitCode = 1; child.connected = false; child.emit("exit", 1, null); }, 0);
  };
}

it("leaves a slow but alive child running: pongs that come seconds late are not a kill", async () => {
  configure = (child) => { child.pongDelayMs = 8_000; };
  const child = await startRunning();
  await advance(120_000);
  expect(child.killed).toEqual([]);
  expect(children).toHaveLength(1);
  expect(supervisor.status().state).toBe("running");
  // It was noticed, though, so the logs show the slowness.
  expect(texts().some((text) => text.startsWith("Web UI has not answered heartbeats for"))).toBe(true);
});

it("gives a child more time under heavy load, but not at rest", async () => {
  load = 4;
  const child = await startRunning();
  child.answering = false;
  await advance(40_000);
  // 40 s of silence at 4 per CPU stays within 15 beats × 4.
  expect(child.killed).toEqual([]);
  child.answering = true;
  await advance(2 * BEAT);
  expect(texts().some((text) => text.startsWith("Web UI answered again after"))).toBe(true);
  // The same silence at rest is a kill.
  load = 0.5;
  child.answering = false;
  await advance(20_000);
  expect(child.killed).toEqual(["SIGKILL"]);
});

it("reaps a child that has really stopped answering, within a bounded time, and starts a new one", async () => {
  const child = await startRunning();
  child.answering = false;
  await advance(10_000);
  // Suspected first, not killed.
  expect(child.killed).toEqual([]);
  expect(diagnostic).toContainEqual([expect.stringMatching(/^Web UI has not answered heartbeats for 6s .*allowing up to 15s/), "warn"]);
  await advance(7_000);
  expect(child.killed).toEqual(["SIGKILL"]);
  expect(diagnostic).toContainEqual([expect.stringMatching(/^Web UI did not answer heartbeats for 17s \(17s wall clock, load 0\.5 per CPU\); restarting it\.$/), "warn"]);
  await advance(1_000);
  expect(texts().some((text) => text.endsWith("Last failure: heartbeat missed for 17s (load 0.5 per CPU)."))).toBe(true);
  expect(children).toHaveLength(2);
  expect(supervisor.status().state).toBe("running");
});

it("even at maximum load a hung child is reaped (15 beats × 8)", async () => {
  load = 50;
  const child = await startRunning();
  child.answering = false;
  await advance(115_000);
  expect(child.killed).toEqual([]);
  await advance(7_000);
  expect(child.killed).toEqual(["SIGKILL"]);
});

it("does not blame the child when the daemon's own event loop stalled", async () => {
  const child = await startRunning();
  await advance(3 * BEAT);
  // The daemon is blocked for 40 s: no tick runs, no pong is read. When it
  // resumes the late tick comes first, the pong queued behind it.
  vi.setSystemTime(Date.now() + 40_000);
  await advance(BEAT);
  expect(child.killed).toEqual([]);
  await advance(5 * BEAT);
  expect(child.killed).toEqual([]);
  expect(children).toHaveLength(1);
  expect(texts().some((text) => /^Daemon event loop stalled for 41s/.test(text))).toBe(true);
});

it("a stalled daemon does not run down the startup deadline either", async () => {
  configure = (child) => { child.readyAfterMs = null; };
  const started = make({ startupMs: 5_000 }).start();
  await advance(BEAT);
  vi.setSystemTime(Date.now() + 30_000);
  await advance(BEAT + 1);
  expect(children[0].killed).toEqual([]);
  children[0].emit("message", { type: "ready", port: 9465, accessToken: token });
  await started;
  expect(supervisor.status().state).toBe("running");
});

it("gives startup more time under load, and still times out a child that never gets ready", async () => {
  load = 4;
  configure = (child) => { child.readyAfterMs = 10_000; };
  const started = make().start();
  await advance(10_000);
  await started;
  // 10 s is past the 3 s base deadline, inside 3 s × 4.
  expect(supervisor.status().state).toBe("running");
  expect(children[0].killed).toEqual([]);
  const stopping = supervisor.stop();
  await advance(1_000);
  await stopping;

  load = 0.5;
  configure = (child) => { child.readyAfterMs = null; };
  children = [];
  const again = make({ maxRestarts: 0 }).start();
  await advance(6_000);
  await again;
  expect(children[0].killed).toEqual(["SIGKILL"]);
  expect(texts()).toContain("Web UI startup timed out after 5s (load 0.5 per CPU).");
});

it("ignores a ready that arrives after the startup deadline gave up on the child", async () => {
  // The child takes a while to die, so its ready is read before its exit.
  configure = (child) => { child.readyAfterMs = null; child.exitDelayMs = 5_000; };
  const started = make({ maxRestarts: 0 }).start();
  await advance(5 * BEAT + 1);
  await started;
  expect(children[0].killed).toEqual(["SIGKILL"]);
  // The ready was already in flight when the deadline fired.
  children[0].emit("message", { type: "ready", port: 9465, accessToken: token });
  expect(supervisor.status().state).not.toBe("running");
  expect(supervisor.status().port).toBeNull();
});

it("retries early, without sitting out the backoff, once the load that caused a failure drops", async () => {
  load = 10;
  configure = (child) => { child.readyAfterMs = null; };
  make({ baseBackoffMs: 5 * 60_000, maxBackoffMs: 5 * 60_000, loadCheckMs: 10_000 }).start();
  // Startup limit at 10 per CPU: 3 s × 8.
  await advance(27_000);
  expect(supervisor.status().state).toBe("backoff");
  expect(children).toHaveLength(1);
  // Still loaded: no early retry.
  await advance(30_000);
  expect(children).toHaveLength(1);
  load = 0.5;
  configure = (child) => { child.readyAfterMs = 0; };
  await advance(10_000);
  expect(children).toHaveLength(2);
  expect(supervisor.status().state).toBe("running");
  expect(texts()).toContain("Machine load dropped to 0.5 per CPU; retrying the web UI now.");
  // The cancelled backoff timer does not start a third child later.
  await advance(5 * 60_000);
  expect(children).toHaveLength(2);
});

it("keeps the full backoff for a failure that was not under load", async () => {
  configure = (child) => { child.readyAfterMs = null; };
  make({ baseBackoffMs: 5 * 60_000, maxBackoffMs: 5 * 60_000, loadCheckMs: 10_000 }).start();
  await advance(6_000);
  expect(supervisor.status().state).toBe("backoff");
  await advance(60_000);
  expect(children).toHaveLength(1);
});

it("a pong queued behind a late tick saves a child that was close to its limit", async () => {
  const child = await startRunning();
  child.answering = false;
  await advance(14 * BEAT);
  // The child answers while the daemon is stalled; the late tick that comes
  // first would push the silence past 15 beats.
  vi.setSystemTime(Date.now() + 40_000);
  child.queuedPong = true;
  await advance(BEAT);
  expect(child.killed).toEqual([]);
  child.answering = true;
  await advance(5 * BEAT);
  expect(child.killed).toEqual([]);
  expect(children).toHaveLength(1);
});

it("reaps a child that reported a startup failure but hangs instead of exiting", async () => {
  configure = (child) => {
    child.readyAfterMs = null;
    const send = child.send.bind(child);
    child.send = (value, callback) => {
      if (value.type === "init") setTimeout(() => child.emit("message", { type: "failed", reason: "other" }), 0);
      return send(value, callback);
    };
  };
  const started = make({ maxRestarts: 0 }).start();
  await advance(0);
  await started;
  expect(children[0].killed).toEqual([]);
  await advance(5 * BEAT);
  expect(children[0].killed).toEqual(["SIGKILL"]);
});

it("a daemon that keeps stalling cannot put off reaping a hung child forever", async () => {
  const child = await startRunning();
  child.answering = false;
  // Every tick comes 30 s late: each credits only 2 beats of silence.
  for (let i = 0; i < 3; i++) {
    vi.setSystemTime(Date.now() + 30_000);
    await advance(BEAT);
  }
  // 6 s credited, but over 60 s (15 beats × 4) of wall-clock silence.
  expect(child.killed).toEqual(["SIGKILL"]);
});

it("a pong read a while after the first overdue tick still saves the child", async () => {
  const child = await startRunning();
  child.answering = false;
  await advance(15 * BEAT);
  vi.setSystemTime(Date.now() + 40_000);
  // Read half a beat after the late tick: past that loop turn, before the next tick.
  setTimeout(() => child.emit("message", { type: "pong" }), 1.5 * BEAT);
  await advance(3 * BEAT);
  expect(child.killed).toEqual([]);
});

it("still retries early when the load had already dropped by the time the child exited", async () => {
  load = 10;
  configure = (child) => { child.readyAfterMs = null; child.exitDelayMs = 2_000; };
  make({ baseBackoffMs: 5 * 60_000, maxBackoffMs: 5 * 60_000, loadCheckMs: 10_000 }).start();
  await advance(26_000);
  expect(children[0].killed).toEqual(["SIGKILL"]);
  load = 0.5;
  configure = (child) => { child.readyAfterMs = 0; };
  await advance(2_000);
  expect(supervisor.status().state).toBe("backoff");
  await advance(10_001);
  expect(children).toHaveLength(2);
  expect(supervisor.status().state).toBe("running");
});

it("a second overdue tick that comes late after a stall does not kill: the answer may be queued behind it", async () => {
  const child = await startRunning();
  child.answering = false;
  await advance(16 * BEAT);
  expect(child.killed).toEqual([]);
  // Now overdue. The daemon stalls; the child's pong waits behind the late tick.
  vi.setSystemTime(Date.now() + 40_000);
  child.queuedPong = true;
  await advance(BEAT);
  expect(child.killed).toEqual([]);
  child.answering = true;
  await advance(5 * BEAT);
  expect(child.killed).toEqual([]);
});

it("an overdue mark lapses when rising load moves the limit out again", async () => {
  configure = (child) => { child.readyAfterMs = null; };
  const started = make().start();
  await advance(4 * BEAT + 1);
  // Past 3 s: overdue once, not killed.
  expect(children[0].killed).toEqual([]);
  load = 4;
  await advance(BEAT);
  load = 0.5;
  // Past the short limit again: this is a first overdue tick, not a second.
  await advance(BEAT);
  expect(children[0].killed).toEqual([]);
  children[0].emit("message", { type: "ready", port: 9465, accessToken: token });
  await started;
  expect(supervisor.status().state).toBe("running");
});

for (const [label, stallMs] of [["a short", 1_500], ["a wall-bound crossing", 45_000]] as const) {
  it(`an answer queued behind the second overdue tick after ${label} stall still saves the child`, async () => {
    const child = await startRunning();
    child.answering = false;
    await advance(16 * BEAT);
    expect(child.killed).toEqual([]);
    vi.setSystemTime(Date.now() + stallMs);
    // The pong arrives during the stall; the tick that ends it runs first.
    child.queuedPong = true;
    await advance(BEAT + 1);
    expect(child.killed).toEqual([]);
    child.answering = true;
    await advance(5 * BEAT);
    expect(child.killed).toEqual([]);
  });
}

it("pongs do not hold off the startup deadline of a child that never gets ready", async () => {
  configure = (child) => { child.readyAfterMs = null; child.pongDelayMs = -1; };
  const started = make({ maxRestarts: 0 }).start();
  // The child answers every ping at once, so a pong lands before every confirmation.
  await advance(6 * BEAT);
  await started;
  expect(children[0].pings).toBeGreaterThan(3);
  expect(children[0].killed).toEqual(["SIGKILL"]);
});

it("any message from the child counts as an answer, not only a pong", async () => {
  const child = await startRunning();
  child.answering = false;
  await advance(16 * BEAT);
  // Overdue; then the child's next message is an RPC (its pong still behind it).
  child.emit("message", { type: "rpc", id: 1, input: {} });
  await advance(5 * BEAT);
  expect(child.killed).toEqual([]);
});

it("never gives up: keeps retrying with capped backoff past the old three-failure limit", async () => {
  configure = failFirst(6);
  const started = make({ baseBackoffMs: 20, maxBackoffMs: 80 }).start();
  await advance(0);
  await started;
  await advance(1_000);
  expect(children).toHaveLength(7);
  expect(supervisor.status()).toMatchObject({ state: "running", port: 9465 });
  // The delay doubles per failure and stays at the cap.
  expect(texts().flatMap((text) => /retrying in (\w+) \(capped/.exec(text)?.[1] ?? [])).toEqual(["20ms", "40ms", "80ms", "80ms", "80ms", "80ms"]);
  // Exactly one error-level line, when quick restarts stopped working.
  const errors = diagnostic.filter(([, level]) => level === "error").map(([text]) => text);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatch(/Web UI down after 3 consecutive failed start\(s\); retrying in/);
  expect(texts()).toContain("Web UI recovered after 6 consecutive failed start(s).");
  const status = JSON.parse(readFileSync(join(root, "web-status.json"), "utf8")) as { state: string; daemonPid: number };
  expect(status).toMatchObject({ state: "running", daemonPid: process.pid });
});

it("forgets consecutive failures only after the child has stayed healthy", async () => {
  configure = failFirst(2);
  const started = make({ baseBackoffMs: 20, maxBackoffMs: 80, healthyResetMs: 500 }).start();
  await advance(0);
  await started;
  // Running about 60 ms in (backoffs of 20 and 40 ms), healthy from about 560 ms.
  await advance(100);
  expect(supervisor.status()).toMatchObject({ state: "running", restarts: 2 });
  await advance(400);
  expect(supervisor.status().restarts).toBe(2);
  await advance(100);
  expect(supervisor.status().restarts).toBe(0);
  expect(children).toHaveLength(3);
});

it("a start() during backoff cancels the pending restart instead of racing it", async () => {
  configure = failFirst(1);
  const started = make({ baseBackoffMs: 500, maxBackoffMs: 500 }).start();
  await advance(0);
  await started;
  expect(supervisor.status().state).toBe("backoff");
  const again = supervisor.start();
  await advance(0);
  await again;
  expect(supervisor.status().state).toBe("running");
  // Past the moment the cancelled restart would have fired (500 ms after the failure).
  await advance(700);
  expect(children).toHaveLength(2);
  expect(supervisor.status().state).toBe("running");
});
