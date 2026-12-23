import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { drawSky } from "../web/src/home/three/sky-canvas.js";
import type { Sky } from "../web/src/home/sky.js";

// What a window's sky draws, call by call, for every phase and weather: each
// frame's calls are pinned by a digest, so a change to any one of them, or to
// their order, shows here.

/** A 2D context that records every call and every style set, numbers rounded. */
function recorder() {
  const calls: string[] = [];
  const state: Record<string, unknown> = { globalAlpha: 1 };
  const round = (v: unknown) => (typeof v === "number" ? Math.round(v * 1e4) / 1e4 : v);
  const ctx = new Proxy(state, {
    get: (target, key: string) => key in target ? target[key] : (...args: unknown[]) => { calls.push(`${key}(${args.map(round).join(",")})`); },
    set: (target, key: string, value: unknown) => { target[key] = value; calls.push(`${key}=${round(value)}`); return true; },
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, calls };
}

const PHASES: Sky["phase"][] = ["night", "dawn", "day", "dusk"];
const WEATHERS: Sky["weather"][] = ["clear", "clouds", "overcast", "fog", "rain", "snow", "storm"];
const TIMES = [0, 0.1, 3.8, 7.5, 11.2, 14.9];

function frames(phase: Sky["phase"], weather: Sky["weather"]) {
  return TIMES.map((t) => {
    const { ctx, calls } = recorder();
    drawSky(ctx, 192, 120, { phase, weather, progress: 0.3, known: true }, t);
    return calls;
  });
}
const digest = (calls: string[]) => createHash("sha256").update(calls.join("\n")).digest("hex").slice(0, 16);

describe("a window's sky", () => {
  it("draws the same calls, in the same order, for every phase, weather and time", () => {
    const drawn: Record<string, string> = {};
    for (const phase of PHASES) for (const weather of WEATHERS) drawn[`${phase} ${weather}`] = frames(phase, weather).map(digest).join(" ");
    expect(drawn).toMatchSnapshot();
  });

  it("ends every frame at full opacity, stars only at night through a light sky, a bolt only in a storm", () => {
    for (const phase of PHASES) for (const weather of WEATHERS) {
      const all = frames(phase, weather);
      for (const calls of all) expect(calls.filter((c) => c.startsWith("globalAlpha=")).at(-1)).toBe("globalAlpha=1");
      const flat = all.flat();
      expect(flat.includes("fillStyle=#f3efe0"), `${phase} ${weather}`).toBe(phase === "night" && ["clear", "clouds"].includes(weather));
      expect(flat.includes("strokeStyle=#fffbe0"), `${phase} ${weather}`).toBe(weather === "storm");
    }
  });
});
