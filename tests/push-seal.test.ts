import { describe, expect, it } from "vitest";
import { clip, ENC_MAX_CHARS, seal, withoutMarkdown } from "../src/push/seal.js";
import { openSealed } from "./helpers/push-relay.js";

const DEVICE = { kid: "0011223344556677", key: Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString("base64") };
const AT = 1_766_400_000_000;

describe("seal", () => {
  it("writes the format the iOS app opens (the app's tests hold the same vector)", () => {
    const nonce = Buffer.from("a0a1a2a3a4a5a6a7a8a9aaab", "hex");
    const enc = seal({ kind: "waiting", title: "整理照片", body: "三本相册排好了，选一本 📷", task: "s12" }, DEVICE, AT, nonce);
    expect(enc).toBe("oKGio6SlpqeoqaqrnToKD3/6Lp0WFqXpNk326EScaSCih25O/mFC/12RV+Vq/6FjA8XIhboaiC6H6GZc+v/8zo1slpfB1+/mJJYZHJRMGvyHh8jCgIuLdOrs9pgrnh9DVUd+/0mStx2Ttm/g7vdAiTmM/Kqs+XsrCARmGXwAVZRmvuYTKGGG");
    expect(openSealed(enc, "waiting", DEVICE)).toEqual({ v: 1, ts: 1_766_400_000, title: "整理照片", body: "三本相册排好了，选一本 📷", task: "s12" });
  });

  it("names the space a message was said in (the app's tests hold the same vector)", () => {
    const nonce = Buffer.from("b0b1b2b3b4b5b6b7b8b9babb", "hex");
    const space = "Zm9yLWEtdGVzdC12ZWN0b3Itb2YtYS1zcGFjZS1pZDAx";
    const enc = seal({ kind: "message", body: "Chapter two reads better now", space }, DEVICE, AT, nonce);
    expect(enc).toBe("sLGys7S1tre4ubq74ncsidb8l30zi7WY/Gq+9LAMeeIlHqMXPKHmiH640FVtKlNOBqyGzNI0gDhZ2ObGDQ9ys29eMNAj5RsSKLlTj9OLW5Ywnjy3IKXuCdtyhnYQ6q3xmUovirvLGqNiLW2NOtQnCP+tVVEYJECPo6qaxEzOlerddNry/Qz7ywpH24AqR62H");
    expect(openSealed(enc, "message", DEVICE)).toEqual({ v: 1, ts: 1_766_400_000, body: "Chapter two reads better now", space });
    expect(openSealed(seal({ kind: "message", body: "hi" }, DEVICE, AT), "message", DEVICE)).not.toHaveProperty("space");
  });

  it("does not open as another kind or under another key id, and never repeats itself", () => {
    const enc = seal({ kind: "message", body: "hi" }, DEVICE, AT);
    expect(() => openSealed(enc, "waiting", DEVICE)).toThrow();
    expect(() => openSealed(enc, "message", { ...DEVICE, kid: "ffffffffffffffff" })).toThrow();
    expect(seal({ kind: "message", body: "hi" }, DEVICE, AT)).not.toBe(enc);
  });

  it("stays under the relay's limit, also when every character is escaped in JSON", () => {
    for (const body of ["字".repeat(5000), '"\n'.repeat(3000), "\u0001".repeat(3000), "👩‍👩‍👧‍👦".repeat(400)]) {
      const enc = seal({ kind: "waiting", title: '"'.repeat(500), body, task: "s1" }, DEVICE, AT);
      expect(enc.length).toBeLessThanOrEqual(ENC_MAX_CHARS);
      expect(openSealed(enc, "waiting", DEVICE)!.body.length).toBeGreaterThan(10);
    }
  });
});

describe("clip", () => {
  it("leaves what fits, and cuts the rest between characters", () => {
    expect(clip("短", 3)).toBe("短");
    for (const unit of ["汉", "👍🏽", "👩‍👩‍👧‍👦", "🇨🇳", "e\u0301"]) {
      const size = Buffer.byteLength(unit);
      for (let max = size * 3 + 3; max < size * 5; max++) {
        const cut = clip(unit.repeat(20), max);
        expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(max);
        expect(cut).toBe(`${unit.repeat(Math.floor((max - 3) / size))}…`);
      }
    }
  });
});

describe("withoutMarkdown", () => {
  it.each([
    ["**Done**: see [the plan](https://example.com/a_(b)) and `npm test`", "Done: see the plan and npm test"],
    ["# Title\n\n> quoted\n\n- one\n* two\n1. three", "Title\n\nquoted\n\n• one\n• two\n1. three"],
    ["```ts\nconst a = 1;\n```", "const a = 1;"],
    ["~~old~~ *new* _it_ __all__", "old new it all"],
    ["a\n\n---\n\nb", "a\n\nb"],
    ["snake_case_name, 2 * 3 * 4, **重点**内容", "snake_case_name, 2 * 3 * 4, 重点内容"],
    ["![chart](https://example.com/c.png)", "chart"],
  ])("%j", (text, plain) => {
    expect(withoutMarkdown(text)).toBe(plain);
  });
});
