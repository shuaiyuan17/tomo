import { appendFileSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { expect, onTestFinished } from "vitest";
import { scriptedSdk } from "./scripted-sdk.js";
import type { TurnHarness } from "./turn-harness.js";

/**
 * A dump of everything a turn harness observed, for a differential check of
 * a refactor: run the harness tests with `TURN_TRACE_DIR` set on two trees and
 * compare the files. One JSON line per harness, keyed by test file, test name
 * and the harness's place in the test (the interleaving and model tests build
 * one per schedule or run). Ids the fake or the code draw at random (uuids)
 * are replaced by their order of first appearance, so equal behaviour gives
 * equal lines. Off unless `TURN_TRACE_DIR` is set.
 */

const DIR = process.env.TURN_TRACE_DIR;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

let current: { h: TurnHarness; codes: () => string[] } | undefined;
let testName: string | undefined;
let seq = 0;

/** Every value as plain JSON, errors as their class and message, uuids numbered in order of first sight. */
function normalized(value: unknown): unknown {
  const ids = new Map<string, string>();
  const text = (s: string) => s.replace(UUID, (u) => {
    let id = ids.get(u.toLowerCase());
    if (!id) ids.set(u.toLowerCase(), id = `uuid${ids.size + 1}`);
    return id;
  });
  const walk = (v: unknown, seen: Set<unknown>): unknown => {
    if (typeof v === "string") return text(v);
    if (v === null || typeof v !== "object") return typeof v === "function" ? "[fn]" : v;
    if (seen.has(v)) return "[cycle]";
    seen.add(v);
    try {
      if (v instanceof Error) return { error: v.name, message: text(v.message) };
      if (v instanceof Map) return [...v].map(([k, x]) => [walk(k, seen), walk(x, seen)]);
      if (v instanceof Set) return [...v].map((x) => walk(x, seen));
      if (Array.isArray(v)) return v.map((x) => walk(x, seen));
      if (v instanceof Promise) return "[promise]";
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v).sort()) out[k] = walk((v as Record<string, unknown>)[k], seen);
      return out;
    } finally {
      seen.delete(v);
    }
  };
  return walk(value, new Set());
}

/** What one harness observed: requests, unowned targets, Stops, sessions opened, links, stats, every CLI the fake ran, and all of it in one order (`events`). */
function traceOf(h: TurnHarness, codes: string[]): unknown {
  return normalized({
    handles: h.handles.map(({ done: _done, ...t }) => t),
    unowned: h.unowned,
    stops: h.stops,
    opens: h.opens,
    prepared: h.prepared,
    links: h.links,
    completions: h.completions,
    stats: h.stats,
    queries: scriptedSdk.queries.map((q) => ({
      n: q.n, key: q.key, sessionId: q.sessionId, options: q.options, closed: q.closed,
      inputs: q.inputs, turns: q.turns, interrupts: q.interrupts, cancels: q.cancels,
    })),
    blocks: scriptedSdk.blocks,
    events: scriptedSdk.events,
    codes,
  });
}

function flush(): void {
  if (!DIR || !current) return;
  const { h, codes } = current;
  current = undefined;
  const file = basename(expect.getState().testPath ?? "unknown");
  mkdirSync(DIR, { recursive: true });
  appendFileSync(join(DIR, `${file}.jsonl`), `${JSON.stringify({ test: testName, seq: seq++, trace: traceOf(h, codes()) })}\n`);
}

/**
 * Called by `createTurnHarness`: the harness before it in the same test is
 * written out first (the fake is reset between them), and the last one when
 * the test ends. `codes`: the checker's codes, read when written.
 */
export function traceHarness(h: TurnHarness, codes: () => string[]): void {
  if (!DIR) return;
  const name = expect.getState().currentTestName;
  if (name !== testName) {
    flush();
    testName = name;
    seq = 0;
    try { onTestFinished(() => { flush(); }); } catch { /* outside a test: written with the next one */ }
  } else {
    flush();
  }
  current = { h, codes };
}

if (DIR) scriptedSdk.beforeReset = () => { flush(); };
