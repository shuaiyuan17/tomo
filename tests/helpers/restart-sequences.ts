import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { vi } from "vitest";
import { log } from "../../src/logger.js";
import { openTomoDb } from "../../src/db/index.js";
import { scriptedSdk } from "./scripted-sdk.js";
import { checkIngress, interruptedNotesOf } from "./ingress-checker.js";
import { JourneyHarness } from "./channel-journey-harness.js";
import { adapterCodes, bootOrFail, seedHistory } from "./adapter-runner.js";

/**
 * Restart sequences (docs/channel-journeys.md, "Restart sequences"): up to
 * three restarts, clean stops and kills mixed, with what people do before,
 * between and after them, on the journeys' world (the real channels and
 * Agent, the fake Bot API, chat.db and imsg, the scripted CLI). After every
 * restart the run is checked (`afterRestart`), at the end every message must
 * be accounted for, and then a clean restart with nothing new must change no
 * store and send nothing, twice (`idempotence`).
 *
 * The space: `SEQUENCE_TRAFFIC` in each of the N+1 slots (the last one
 * traffic that settles), `stop` or `kill` for each of the N restarts. `RESTART_SEQ_SEED` (else `FC_SEED`) picks the
 * sample; `RESTART_SEQ_RUNS` sizes it; `RESTART_SEQ_ONLY` runs one sequence
 * by its label, which a failure prints.
 */

type Restart = "stop" | "kill";

/**
 * What happens in one slot:
 * - `none`: nothing;
 * - `tg`, `im`: the owner writes once on Telegram, on iMessage, and the slot
 *   lasts until it is answered (iMessage's settle window, 60 s here, passes);
 * - `imQueued`: the owner writes on iMessage and the restart comes inside the
 *   settle window: the message is accepted, no turn has started;
 * - `turn`: the owner writes on Telegram and its turn is still running at the restart;
 * - `cli`: a turn the CLI started itself (a background task's report) is still running at the restart.
 */
export type Traffic = "none" | "tg" | "im" | "imQueued" | "turn" | "cli";
const SEQUENCE_TRAFFIC: readonly Traffic[] = ["none", "tg", "im", "imQueued", "turn", "cli"];
/** A turn left running only ends at a restart (the scripted CLI never ends it), so the last slot is never one. */
const LAST_SLOT_TRAFFIC: readonly Traffic[] = SEQUENCE_TRAFFIC.filter((t) => t !== "turn" && t !== "cli");

export interface Sequence {
  /** One more than `restarts`: before the first restart, between each two, after the last. */
  traffic: Traffic[];
  restarts: Restart[];
}

export const sequenceLabel = (s: Sequence): string => s.traffic.map((t, i) => (i < s.restarts.length ? `${t} ${s.restarts[i]}` : t)).join(" ");

export function parseSequence(label: string): Sequence {
  const words = label.trim().split(/\s+/);
  const traffic: Traffic[] = [];
  const restarts: Restart[] = [];
  words.forEach((w, i) => {
    if (i % 2 === 0) {
      if (!SEQUENCE_TRAFFIC.includes(w as Traffic)) throw new Error(`not a traffic kind: ${w}`);
      traffic.push(w as Traffic);
    } else {
      if (w !== "stop" && w !== "kill") throw new Error(`not a restart: ${w}`);
      restarts.push(w);
    }
  });
  if (traffic.length !== restarts.length + 1) throw new Error(`a sequence ends with traffic: ${label}`);
  if (!LAST_SLOT_TRAFFIC.includes(traffic.at(-1)!)) throw new Error(`a sequence ends with traffic that settles: ${label}`);
  return { traffic, restarts };
}

/** Every sequence with `n` restarts and traffic drawn from `kinds` in its first slot only (the rest `none`). */
export function firstSlotSequences(n: number, kinds: readonly Traffic[] = SEQUENCE_TRAFFIC): Sequence[] {
  const out: Sequence[] = [];
  for (let mask = 0; mask < 2 ** n; mask++) {
    const restarts = Array.from({ length: n }, (_, i): Restart => ((mask >> i) & 1 ? "kill" : "stop"));
    for (const t of kinds) out.push({ traffic: [t, ...Array<Traffic>(n).fill("none")], restarts });
  }
  return out;
}

/** mulberry32: small, seeded, the same on every machine. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `runs` sequences of 1 to `maxRestarts` restarts, every slot drawn, from `seed`. */
export function sampleSequences(seed: number, runs: number, maxRestarts = 3): Sequence[] {
  const next = random(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
  return Array.from({ length: runs }, () => {
    const n = 1 + Math.floor(next() * maxRestarts);
    const traffic = Array.from({ length: n + 1 }, (_, i) => pick(i < n ? SEQUENCE_TRAFFIC : LAST_SLOT_TRAFFIC));
    return { traffic, restarts: Array.from({ length: n }, () => pick(["stop", "kill"] as const)) };
  });
}

const SETTLE_MS = 60_000;
/** The final recovery: iMessage's settle window, the channels' back-offs, imsg's give-up window (5 minutes). */
const RECOVERY_MS = 8 * 60_000;

/**
 * Reports a start rewrites by design, not stores: the iMessage checks
 * `tomo status` reads start clean each run (`OwnAddressWatch`).
 */
const STATUS_FILES = new Set(["data/imessage/checks.json"]);

/**
 * Every store as bytes, for idempotence: each tomo.db table's rows, each file
 * under the home (the session registry, transcripts, the imsg cursor and
 * dedupe, pauses and summons), and how far Telegram was told it may forget
 * updates. SQLite's own files are read through the database, not as bytes.
 */
function storeSnapshot(h: JourneyHarness): Map<string, string> {
  const out = new Map<string, string>();
  const dbPath = join(h.home, "data", "tomo.db");
  if (existsSync(dbPath)) {
    const db = openTomoDb(dbPath, { readOnly: true });
    try {
      for (const { name } of db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")) {
        out.set(`db:${name}`, JSON.stringify(db.all(`SELECT * FROM "${name}" ORDER BY rowid`)));
      }
    } finally { db.close(); }
  }
  const walk = (dir: string): void => {
    for (const f of readdirSync(dir)) {
      const path = join(dir, f);
      const rel = relative(h.home, path);
      if (statSync(path).isDirectory()) walk(path);
      else if (!/^data\/tomo\.db(-wal|-shm|-journal)?$/.test(rel) && !rel.endsWith(".lock") && !STATUS_FILES.has(rel)) out.set(`file:${rel}`, createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 16));
    }
  };
  walk(h.home);
  out.set("telegram:confirmedThrough", String(h.telegram.confirmedThrough));
  return out;
}

/** What differs between two snapshots, as keys. */
function snapshotDiff(a: Map<string, string>, b: Map<string, string>): string[] {
  return [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k)).sort();
}

const errorLines = (): number => vi.mocked(log.error).mock.calls.length;
const errorTexts = (from: number): string[] => vi.mocked(log.error).mock.calls.slice(from).map((c) => String(c.find((x) => typeof x === "string") ?? c[0]));
const sends = (h: JourneyHarness): number => h.landed().length;

/** Codes that never hold, whatever the restart was: the ingress checker's, less what a message still in flight shows. */
function standing(h: JourneyHarness, failures: readonly number[]): string[] {
  const now = checkIngress(h.facts()).filter((c) => !/^(lost|waiting):/.test(c));
  return [...now, ...adapterCodes(h, failures)];
}

/** The clean-restart checks the sequence's restarts and the final idempotence share: no error-level line, nothing sent unless asked for. */
function cleanRestartCodes(h: JourneyHarness, label: string, errorsFrom: number, sendsFrom: number, quiet: boolean): string[] {
  const out: string[] = [];
  for (const line of errorTexts(errorsFrom)) out.push(`error-logged:${label}:${line.slice(0, 80)}`);
  if (quiet && sends(h) !== sendsFrom) out.push(`sent:${label}`);
  return out;
}

/** How many messages had landed when each message was sent (`falseSentClaims`). */
async function play(h: JourneyHarness, t: Traffic, landedAtSend: Map<string, number>): Promise<void> {
  const before = h.sent.length;
  const landed = sends(h);
  try {
    await playTraffic(h, t);
  } finally {
    for (const m of h.sent.slice(before)) landedAtSend.set(m.id, landed);
  }
}

async function playTraffic(h: JourneyHarness, t: Traffic): Promise<void> {
  switch (t) {
    case "none":
      return;
    case "tg":
      h.telegramOwner(`tango ${h.sent.length}`);
      await h.idle();
      return;
    case "im":
      h.imsgOwner(`india ${h.sent.length}`);
      await h.idle();
      await h.advance(SETTLE_MS + 1_000);
      return;
    case "imQueued":
      h.imsgOwner(`queued ${h.sent.length}`);
      await h.idle();
      return;
    case "turn":
      scriptedSdk.script([{ hang: true }]);
      h.telegramOwner(`hotel ${h.sent.length}`);
      await h.idle();
      return;
    case "cli": {
      const owner = scriptedSdk.current("dm:owner");
      // A background report needs the owner's live CLI: give it one first.
      if (!owner || owner.closed || owner.transport.process.exitCode !== null || owner.n < h.current.queryFrom) {
        h.telegramOwner(`warm ${h.sent.length}`);
        await h.idle();
      }
      scriptedSdk.current("dm:owner")?.cliTurn([{ text: "background report" }, { hang: true }]);
      await h.idle();
      return;
    }
  }
}

export interface SequenceResult {
  label: string;
  codes: string[];
}

/**
 * Run one sequence and check it:
 * - after every restart, the standing codes (nothing answered or ingested
 *   twice, no reply in the wrong chat, no cursor or offset past an
 *   undurable message or moving back, no start that failed); after a clean
 *   stop, no error-level line from the stop or the start that follows;
 * - at the end, after recovery, every message accounted for; in a sequence
 *   with no kill, none recorded as not processed (`clean-unprocessed:`); no
 *   interrupted note saying something was sent after a message when nothing
 *   was (`note-claims-sent:`);
 * - then `idempotence`.
 */
export async function runSequence(s: Sequence): Promise<SequenceResult> {
  const label = sequenceLabel(s);
  const h = new JourneyHarness({ config: { imessageInboundSettleMs: SETTLE_MS } });
  const failures: number[] = [];
  const codes = new Set<string>();
  const add = (cs: Iterable<string>) => { for (const c of cs) codes.add(c); };
  const landedAtSend = new Map<string, number>();
  try {
    seedHistory(h);
    await bootOrFail(h, failures, { untilStarted: true });
    await play(h, s.traffic[0]!, landedAtSend);
    for (let i = 0; i < s.restarts.length; i++) {
      const errorsFrom = errorLines();
      const sendsFrom = sends(h);
      if (s.restarts[i] === "kill") h.kill("sequence");
      else await h.stop();
      await bootOrFail(h, failures, { untilStarted: true });
      for (const c of standing(h, failures)) codes.add(`${c}@${i + 1}`);
      if (s.restarts[i] === "stop") add(cleanRestartCodes(h, `restart${i + 1}`, errorsFrom, sendsFrom, false));
      await play(h, s.traffic[i + 1]!, landedAtSend);
    }
    for (let t = 0; t < RECOVERY_MS && h.current.alive; t += SETTLE_MS) await h.advance(SETTLE_MS);
    add(checkIngress(h.facts(), { final: true }));
    add(adapterCodes(h, failures));
    if (!s.restarts.includes("kill")) add(cleanGaveUp(h));
    add(falseSentClaims(h, landedAtSend));
    add(await idempotence(h, failures));
    await h.stop();
    return { label, codes: [...codes].sort() };
  } finally {
    h.dispose();
  }
}

/**
 * A message a clean stop left marked as not processed: a clean stop leaves
 * waiting work for the next start, and a turn it cut short is told to the
 * next as interrupted, never given up.
 */
function cleanGaveUp(h: JourneyHarness): string[] {
  const out: string[] = [];
  const lines = h.transcript("dm:owner");
  lines.forEach((l, i) => {
    if (l.role !== "assistant" || !l.content.startsWith("[not processed")) return;
    const user = lines.slice(0, i).reverse().find((u) => u.role === "user");
    const m = user && h.sent.find((x) => user.content.includes(x.text));
    out.push(`clean-unprocessed:${m?.id ?? `line${i}`}`);
  });
  return out;
}

/**
 * An interrupted note may say the record showed something sent after a
 * message only when something did land in the owner's chats after it, from
 * a process before the one that read the note: told otherwise, the model
 * may take the message as answered and leave it.
 */
function falseSentClaims(h: JourneyHarness, landedAtSend: ReadonlyMap<string, number>): string[] {
  const out: string[] = [];
  const f = h.facts();
  const landed = h.landed();
  for (const m of h.sent) {
    for (const n of interruptedNotesOf(f, m)) {
      const at = n.note.indexOf(m.text);
      const claim = n.note.slice(at, n.note.indexOf("]", at) + 1);
      if (!claim.includes("showed something sent")) continue;
      const reader = n.turn?.world ?? Infinity;
      if (!landed.slice(landedAtSend.get(m.id) ?? 0).some((d) => d.world < reader)) out.push(`note-claims-sent:${m.id}`);
    }
  }
  return out;
}

/**
 * Two clean restarts with nothing new: neither changes a store, sends
 * anything or logs an error, and the second leaves what the first left.
 * Run on a settled world (every message answered).
 */
async function idempotence(h: JourneyHarness, failures: number[]): Promise<string[]> {
  const out: string[] = [];
  let before = storeSnapshot(h);
  for (const n of [1, 2]) {
    const errorsFrom = errorLines();
    const sendsFrom = sends(h);
    await h.stop();
    await bootOrFail(h, failures, { untilStarted: true });
    await h.advance(SETTLE_MS);
    const after = storeSnapshot(h);
    for (const k of snapshotDiff(before, after)) out.push(`changed:idle-restart${n}:${k}`);
    out.push(...cleanRestartCodes(h, `idle-restart${n}`, errorsFrom, sendsFrom, true));
    before = after;
  }
  return out;
}
