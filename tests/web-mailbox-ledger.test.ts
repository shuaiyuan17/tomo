import { describe, expect, it } from "vitest";
import type { WebChannel } from "../src/channels/web.js";
import { useWebChannels } from "./helpers/web-channel.js";

const webChannel = useWebChannels();

/** A small deterministic generator, so a failing run can be replayed from its seed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** What the channel holds, read where it keeps it: the mailbox's three running totals and what they are totals of. */
function ledger(channel: WebChannel) {
  const inner = channel as unknown as {
    pendingTextBytes: number; reservedTextBytes: number; blockBytes: number;
    blocks: { requestId: string }[];
    receipts: Map<string, { settled: boolean; request: { text?: string; reply?: unknown } }>;
  };
  const held = [...inner.receipts.values()].filter((receipt) => receipt.request.text !== undefined);
  return {
    counted: { text: inner.pendingTextBytes, reserved: inner.reservedTextBytes, blocks: inner.blockBytes },
    actual: {
      text: held.reduce((sum, { request }) => sum + bytes(request.text) + (request.reply ? bytes(request.reply) : 0), 0),
      reserved: 0,
      blocks: inner.blocks.reduce((sum, block) => sum + bytes(block), 0),
    },
  };
}

describe("the web mailbox's byte totals", () => {
  it.each([1, 2, 3, 4, 5, 6])("equal what the receipts and blocks hold after any order of events (seed %i)", async (seed) => {
    const random = seeded(seed);
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
    const { channel, bus, handler } = webChannel();
    const ids: string[] = [];
    const said = new Map<string, string[]>();
    const any = () => (ids.length ? pick(ids) : "none");
    /** How often each kind of event did something, so a run that exercises nothing fails. */
    const did = { taken: 0, quoted: 0, turnedAway: 0, said: 0, tookBack: 0, settledEarly: 0 };
    for (let step = 0; step < 400; step++) {
      const roll = random();
      if (roll < 0.3) {
        const requestId = `00000000-0000-4000-8000-${(seed * 100_000 + step).toString(16).padStart(12, "0")}`;
        const how = random();
        // The agent takes it, refuses it, or fails while taking it.
        if (how < 0.15) handler.mockResolvedValueOnce(false);
        else if (how < 0.3) handler.mockRejectedValueOnce(new Error("no"));
        const reply = random() < 0.3 ? { reply: { text: "q".repeat(Math.floor(random() * 400)) } } : {};
        if (reply.reply) did.quoted++;
        await channel.receive({ requestId, text: "t".repeat(1 + Math.floor(random() * 2000)), ...reply }).then(() => did.taken++, (error: unknown) => {
          did.turnedAway++;
          // Only the agent turns one away here: a message the channel itself would not read tests nothing.
          expect((error as { code?: string }).code, `step ${step}`).not.toBe("invalid_message");
        });
        ids.push(requestId);
        // Turned away, it is settled at once and holds nothing.
        if (how < 0.3) expect(channel.request(requestId).text).toBeUndefined();
      } else if (roll < 0.55) {
        const requestId = any();
        const text = `b${step} ${"x".repeat(Math.floor(random() * 3000))}`;
        await channel.send({ chatId: requestId, text }).then(() => { did.said++; said.set(requestId, [...(said.get(requestId) ?? []), text]); }, () => undefined);
      } else if (roll < 0.65) {
        const spoken = [...said.keys()];
        const requestId = spoken.length ? pick(spoken) : "none";
        const texts = said.get(requestId) ?? [];
        if (texts.length && await channel.retractBlock(requestId, pick(texts), 0)) did.tookBack++;
      } else if (roll < 0.75) {
        const requestId = any();
        const open = channel.request(requestId).text !== undefined;
        channel.settleMessage(requestId, pick(["refused", "unknown"] as const));
        if (open && channel.request(requestId).text === undefined) did.settledEarly++;
      } else if (roll < 0.9) {
        bus.publish({ type: "turn.end", sessionKey: "dm:owner", requestId: any(), source: "user", ok: random() < 0.7, ...(random() < 0.2 ? { uncertain: true } : {}), durationMs: 1 });
      } else {
        const requestId = any();
        bus.publish(pick([
          { type: "turn.handoff", sessionKey: "dm:owner", requestId } as const,
          { type: "turn.requeue", sessionKey: "dm:owner", requestId } as const,
          { type: "turn.start", sessionKey: "dm:owner", requestId, source: "user" } as const,
        ]));
      }
      const now = ledger(channel);
      expect(now.counted, `step ${step}`).toEqual(now.actual);
    }
    for (const [what, times] of Object.entries(did)) expect(times, what).toBeGreaterThan(3);
    // Every request ends: nothing is left held.
    for (const requestId of ids) bus.publish({ type: "turn.end", sessionKey: "dm:owner", requestId, source: "user", ok: true, durationMs: 1 });
    expect(ledger(channel).counted).toEqual({ text: 0, reserved: 0, blocks: 0 });
  });

  it("a request settled before its turn ended keeps what it said until the turn ends", async () => {
    const { channel, bus } = webChannel();
    const requestId = "00000000-0000-4000-8000-000000000001";
    await channel.receive({ requestId, text: "hello" });
    await channel.send({ chatId: requestId, text: "a first block" });
    channel.settleMessage(requestId, "unknown");
    // Settled: it takes no more blocks, and the one it has still shows (and still counts).
    await expect(channel.send({ chatId: requestId, text: "too late" })).rejects.toThrow("Web outlet unavailable");
    expect(channel.snapshot().blocks.map((block) => block.text)).toEqual(["a first block"]);
    expect(ledger(channel).counted.blocks).toBeGreaterThan(0);
    bus.publish({ type: "turn.end", sessionKey: "dm:owner", requestId, source: "user", ok: true, durationMs: 1 });
    expect(channel.snapshot().blocks).toEqual([]);
    expect(ledger(channel).counted).toEqual({ text: 0, reserved: 0, blocks: 0 });
    // The turn's end has the last word on how it went.
    expect(channel.request(requestId).state).toBe("completed");
  });
});
