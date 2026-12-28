import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PerspectiveCamera } from "three";
import type { HomeScene } from "../src/home/scene.js";
import type { HomeStage } from "../web/src/home/three/stage.js";
import { seeded } from "./helpers/seeded-random.js";

/**
 * The stage's part of wandering, without a GPU: three.js's renderer and the
 * orbit controls are stand-ins, the browser's clock and timers are faked.
 * What is checked is where the stage sends each character (its target and
 * the move it planned), not what is drawn.
 */

vi.mock("three", async (actual) => {
  const three = await actual<typeof import("three")>();
  class WebGLRenderer {
    shadowMap = { enabled: false, type: 0 };
    domElement = {};
    setPixelRatio() {} setSize() {} render() {} dispose() {} forceContextLoss() {}
  }
  return { ...three, WebGLRenderer };
});
vi.mock("three/examples/jsm/controls/OrbitControls.js", async () => {
  const { Vector3 } = await import("three");
  class OrbitControls {
    target = new Vector3(); cursor = new Vector3(); enableDamping = true; minPolarAngle = 0; maxPolarAngle = Math.PI;
    addEventListener() {} update() { return false; } dispose() {}
  }
  return { OrbitControls };
});

let clock = 0;
beforeEach(() => {
  vi.useFakeTimers();
  clock = 1000;
  vi.stubGlobal("performance", { now: () => clock * 1000 });
  vi.stubGlobal("window", { devicePixelRatio: 1 });
  // documentElement: the web's i18n reads the served locale from it when the stage first loads it.
  vi.stubGlobal("document", { fonts: undefined, documentElement: { dataset: {} }, createElement: () => ({ getContext: () => null, width: 0, height: 0 }) });
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const SCENE: HomeScene = {
  version: 1,
  room: { size: [6, 3, 6], floor: "#a9825b", walls: "#d9cdb6" },
  kinds: { crab: { parts: [{ shape: "sphere", size: [0.5, 0.3, 0.4] }] } },
  objects: [{ id: "desk", shape: "box", size: [1.4, 0.75, 0.7], at: [-1.8, 0, -2.4] }],
  spots: {
    cushion: { at: [0, 0, 0.5] }, window: { at: [2, 0, -2] }, "pool-side": { at: [-2, 0, 1.5] }, "desk-chair": { at: [-1.8, 0, -1.6], facing: 180 },
  },
  characters: {
    tomo: { kind: "crab", spot: "cushion", rules: [{ when: "working", spot: "desk-chair" }], walk: { speed: 0.8 },
      wander: { spots: ["cushion", "window", "pool-side"], every: [30, 90] } },
  },
};
type Part = { node: { reactions?: unknown[] }; target: { visible: boolean } };
type Character = {
  spot?: string; by?: string; to: number[]; start: number; leaving: boolean; walking: boolean;
  plan: { kind: string; duration: number } | null; wander: { leaveAt: number } | null;
  anchor: { scale: { x: number; y: number } }; body: { parts: Part[] };
};
/** The stage's private state the tests read or replace. */
type StageInternals = {
  characters: Map<string, Character>; built: { parts: Part[] };
  tick(time: number): void; stepCharacter(c: Character, now: number, dt: number): boolean; drawWindows(): boolean;
  fast: boolean; fastUntil: number; lastTime: number; cameraGlide: unknown; distance: number;
  controls: { dampingFactor: number; panSpeed: number; update(): boolean };
  renderer: { setSize(): void; render(): void }; scene: { background: { getHexString(): string } | null }; camera: PerspectiveCamera;
};
const inside = (made: HomeStage) => made as unknown as StageInternals;

const SKY = { known: false, progress: 0.5, weather: "clear" } as never;
const state = (conditions: string[]) => ({ conditions: new Set(conditions), values: {}, subagents: [], hasPet: false, sky: SKY });

async function stage(reduced = false) {
  const { HomeStage } = await import("../web/src/home/three/stage.js");
  const made = new HomeStage({} as HTMLCanvasElement, (name) => name);
  made.random = seeded(7);
  made.reducedMotion = reduced;
  made.setScene(structuredClone(SCENE), "r1");
  made.setState(state(["idle", "day"]));
  const tomo = () => inside(made).characters.get("tomo")!;
  /** Moves the fake clock on, firing what is due. */
  const wait = (seconds: number) => { clock += seconds; vi.advanceTimersByTime(seconds * 1000); };
  return { made, tomo, wait };
}

describe("a character's girth", () => {
  it("Tomo widens as the conversation fills and thins again after a compaction, over a few frames", async () => {
    const { made } = await stage();
    const internals = inside(made);
    const width = () => internals.characters.get("tomo")!.anchor.scale.x;
    const frames = (n: number) => { for (let i = 0; i < n; i++) { clock += 0.05; internals.tick(clock * 1000); } };
    frames(20);
    expect(width()).toBeCloseTo(1, 2);
    made.setState({ ...state(["idle", "day"]), fill: 1 });
    frames(2);
    expect(width()).toBeGreaterThan(1.01);
    expect(width()).toBeLessThan(1.19);
    frames(60);
    expect(width()).toBeCloseTo(1.2, 2);
    expect(internals.characters.get("tomo")!.anchor.scale.y).toBeLessThan(1.1);
    made.setState({ ...state(["idle", "day"]), fill: 0 });
    frames(60);
    expect(width()).toBeCloseTo(0.95, 2);
    made.dispose();
  });
});

describe("the stage wanders", () => {
  it("while idle it strolls from spot to spot at its own pace, the next only after its stay", async () => {
    const { tomo, wait } = await stage();
    const visited = [tomo().spot];
    const durations: number[] = [];
    expect(tomo().by).toBe("wander");
    for (let i = 0; i < 6; i++) {
      const leave = tomo().wander!.leaveAt;
      const before = tomo().spot;
      wait(Math.max(0, leave - clock - 1));
      expect(tomo().spot).toBe(before);
      wait(1.1);
      expect(tomo().spot).not.toBe(before);
      // A stroll at 0.8 m/s with no limit (a rule's move takes 3.5 s at most).
      expect(tomo().plan).not.toBeNull();
      durations.push(tomo().plan!.duration);
      visited.push(tomo().spot);
    }
    expect(new Set(visited).size).toBe(3);
    // window ↔ pool-side is over 5 m: more than 3.5 s at 0.8 m/s.
    expect(Math.max(...durations)).toBeGreaterThan(5);
  });

  it("a rule interrupts the stroll at once; when it ends it stays once, then wanders on", async () => {
    const { made, tomo, wait } = await stage();
    wait(tomo().wander!.leaveAt - clock + 0.05);
    expect(tomo().plan).not.toBeNull();
    wait(0.5);
    // Mid-stroll, a turn starts.
    made.setState(state(["working", "by:owner", "day"]));
    expect(tomo()).toMatchObject({ spot: "desk-chair", by: "rule", wander: null, to: [-1.8, 0, -1.6] });
    expect(tomo().plan!.duration).toBeLessThanOrEqual(3.5);
    // No wander timer moves it while the rule holds.
    wait(600);
    expect(tomo().spot).toBe("desk-chair");
    // The turn ends: it stays at the desk once, then strolls off.
    made.setState(state(["idle", "day"]));
    expect(tomo()).toMatchObject({ spot: "desk-chair", by: "wander" });
    const stay = tomo().wander!.leaveAt - clock;
    expect(stay).toBeGreaterThanOrEqual(30); expect(stay).toBeLessThanOrEqual(90);
    wait(stay + 0.1);
    expect(["cushion", "window", "pool-side"]).toContain(tomo().spot);
  });

  it("under reduced motion it does not wander: it stands at its spot, and stops wandering when the setting comes on", async () => {
    const reduced = await stage(true);
    expect(reduced.tomo()).toMatchObject({ spot: "cushion", by: "spot", wander: null, plan: null });
    reduced.wait(3600);
    expect(reduced.tomo()).toMatchObject({ spot: "cushion", by: "spot", wander: null });

    const { made, tomo, wait } = await stage();
    wait(tomo().wander!.leaveAt - clock + 0.05);
    made.reducedMotion = true;
    expect(tomo()).toMatchObject({ spot: "cushion", by: "spot", wander: null, plan: null, to: [0, 0, 0.5] });
    wait(3600);
    expect(tomo().spot).toBe("cushion");
  });

  it("paused, status updates and the clock do not move the wander on; back on the page it takes one step", async () => {
    const { made, tomo, wait } = await stage();
    const before = { spot: tomo().spot, wander: { ...tomo().wander! } };
    made.pause();
    wait(tomo().wander!.leaveAt - clock + 500);
    // A status update arrives while the tab is hidden.
    made.setState(state(["idle", "day"]));
    expect(tomo().spot).toBe(before.spot);
    expect(tomo().wander).toEqual(before.wander);
    made.setState(state(["idle", "day"]));
    expect(tomo().wander).toEqual(before.wander);
    made.resume();
    expect(tomo().spot).not.toBe(before.spot);
    expect(tomo().wander!.leaveAt - clock).toBeGreaterThanOrEqual(30);
  });

  it("paused (the tab hidden), a due wander waits for the page to come back, and then takes one step", async () => {
    const { made, tomo, wait } = await stage();
    const before = tomo().spot;
    made.pause();
    wait(tomo().wander!.leaveAt - clock + 500);
    expect(tomo().spot).toBe(before);
    made.resume();
    expect(tomo().spot).not.toBe(before);
    expect(tomo().wander!.leaveAt - clock).toBeGreaterThanOrEqual(30);
  });
});

describe("a stroll the stage cannot plan", () => {
  const withWander = async (wander: { spots: string[]; every: [number, number] }) => {
    const { HomeStage } = await import("../web/src/home/three/stage.js");
    const scene = structuredClone(SCENE);
    scene.characters!.tomo!.wander = wander;
    const made = new HomeStage({} as HTMLCanvasElement, (name) => name);
    made.random = seeded(7);
    made.setScene(scene, "r1");
    made.setState(state(["idle", "day"]));
    return { made, tomo: () => inside(made).characters.get("tomo")! };
  };

  it("new on the page with no stay, it steps on at once without a walk (there is no one yet to walk)", async () => {
    const { tomo } = await withWander({ spots: ["cushion", "window", "pool-side"], every: [0, 0] });
    expect(tomo().by).toBe("wander");
    expect(["cushion", "window", "pool-side"]).toContain(tomo().spot);
    expect(tomo().plan).toBeNull();
    expect(tomo().wander!.leaveAt).toBe(clock);
  });
});

describe("the stage keeps characters apart", () => {
  it("on first load Tomo's random pick avoids where the pet's rules put it (placed after Tomo)", async () => {
    const { HomeStage } = await import("../web/src/home/three/stage.js");
    const scene = structuredClone(SCENE);
    scene.kinds!.cat = { parts: [{ shape: "sphere", size: [0.2, 0.2, 0.2] }] };
    // The pet stands at "window" (its own spot) and goes to "pool-side" to sleep: both are wander spots of Tomo's.
    scene.characters!.pet = { kind: "cat", spot: "window", rules: [{ when: "pet:sleeping", spot: "pool-side" }] };
    for (const [conditions, taken] of [[["idle", "day"], "window"], [["idle", "day", "pet:sleeping"], "pool-side"]] as const) {
      for (let seed = 0; seed < 40; seed++) {
        const made = new HomeStage({} as HTMLCanvasElement, (name) => name);
        made.random = seeded(seed);
        made.setScene(scene, "r1");
        made.setState({ ...state([...conditions]), hasPet: true });
        const cast = inside(made).characters;
        expect(cast.get("pet")!.spot).toBe(taken);
        expect(cast.get("tomo")!.spot).not.toBe(taken);
        made.dispose();
      }
    }
  });
});

describe("the stage's others", () => {
  type Cast = StageInternals["characters"];
  const crowd = (): HomeScene => {
    const scene = structuredClone(SCENE);
    scene.kinds!.dog = { parts: [{ shape: "sphere", size: [0.5, 0.35, 0.9] }] };
    scene.kinds!.cat = { parts: [{ shape: "sphere", size: [0.2, 0.2, 0.2] }] };
    scene.spots!.rug = { at: [1, 0, 1.5] };
    const spots = ["cushion", "window", "pool-side", "rug"];
    scene.characters!.pet = { kind: "cat", spot: "pool-side", wander: { spots, every: [5, 10] } };
    scene.characters!.tomo!.wander = { spots, every: [5, 10] };
    scene.characters!.others = {
      momo: { kind: "dog", spot: "window", walk: { speed: 1.1, radius: 0.35 }, wander: { spots, every: [5, 10] } },
      rex: { kind: "dog", spot: "rug", wander: { spots, every: [5, 10] } },
    };
    return scene;
  };
  const make = async (scene: HomeScene, seed: number, conditions = ["idle", "day"], hasPet = true, reduced = false) => {
    const { HomeStage } = await import("../web/src/home/three/stage.js");
    const made = new HomeStage({} as HTMLCanvasElement, (name) => name);
    made.random = seeded(seed);
    made.reducedMotion = reduced;
    made.setScene(scene, "r1");
    made.setState({ ...state(conditions), hasPet });
    return { made, cast: inside(made).characters };
  };
  /** Where every character still on the stage is at or heading to: no two the same. */
  const apart = (cast: Cast) => {
    const targets = [...cast.values()].filter((c) => !c.leaving).map((c) => c.to.join(","));
    expect(new Set(targets).size).toBe(targets.length);
  };

  it("are drawn whether or not there is a pet, keyed by name, and wander like the pet", async () => {
    const { cast } = await make(crowd(), 3, ["idle", "day"], false);
    expect([...cast.keys()].sort()).toEqual(["others.momo", "others.rex", "tomo"]);
    expect(cast.get("others.momo")!.by).toBe("wander");
    // While Tomo works, the others still wander (Tomo goes to its rule's spot).
    const working = await make(crowd(), 3, ["working", "by:owner", "day"]);
    expect(working.cast.get("tomo")!.by).toBe("rule");
    expect(working.cast.get("others.rex")!.by).toBe("wander");
  });

  it("four characters wandering over four spots never stand at, or head for, the same one: from the first placement, and on every step", async () => {
    for (let seed = 0; seed < 25; seed++) {
      const { made, cast } = await make(crowd(), seed);
      expect(cast.size).toBe(4);
      apart(cast);
      let moved = 0;
      for (let step = 0; step < 12; step++) {
        const before = [...cast.values()].map((c) => c.spot).join();
        const next = Math.min(...[...cast.values()].map((c) => c.wander?.leaveAt ?? Infinity));
        clock = Math.max(clock, next) + 0.05; vi.advanceTimersByTime(Math.max(0, (next - clock) * 1000) + 100);
        made.setState({ ...state(["idle", "day"]), hasPet: true });
        apart(cast);
        if ([...cast.values()].map((c) => c.spot).join() !== before) moved++;
      }
      // Four characters on four spots can never move (each spot is taken); they stay put, apart.
      expect(moved).toBe(0);
      made.dispose();
    }
  });

  it("with a spot to spare they take turns moving, and still never share one; a rule's spot is kept free of random picks", async () => {
    for (let seed = 0; seed < 25; seed++) {
      const scene = crowd();
      scene.spots!.corner = { at: [2.2, 0, 2.2] };
      scene.spots!.door = { at: [-2.2, 0, 2.4] };
      for (const who of [scene.characters!.tomo!, scene.characters!.pet!, ...Object.values(scene.characters!.others!)]) who.wander!.spots.push("corner", "door");
      // rex goes to the window at night (a rule): nobody else may be put there.
      scene.characters!.others!.rex.rules = [{ when: "night", spot: "window" }];
      const { made, cast } = await make(scene, seed, ["idle", "night"]);
      expect(cast.get("others.rex")).toMatchObject({ spot: "window", by: "rule" });
      apart(cast);
      let moved = 0;
      for (let step = 0; step < 10; step++) {
        const before = [...cast.values()].map((c) => c.spot).join();
        const next = Math.min(...[...cast.values()].map((c) => c.wander?.leaveAt ?? Infinity));
        clock = Math.max(clock, next) + 0.05; vi.advanceTimersByTime(100);
        made.setState({ ...state(["idle", "night"]), hasPet: true });
        apart(cast);
        for (const [key, c] of cast) if (key !== "others.rex") expect(c.spot).not.toBe("window");
        if ([...cast.values()].map((c) => c.spot).join() !== before) moved++;
      }
      expect(moved).toBeGreaterThan(0);
      made.dispose();
    }
  });

  it("under reduced motion the others stand at their spots too", async () => {
    const { cast } = await make(crowd(), 1, ["idle", "day"], true, true);
    expect(cast.get("others.momo")).toMatchObject({ spot: "window", by: "spot", wander: null, plan: null });
    expect(cast.get("others.rex")).toMatchObject({ spot: "rug", by: "spot", wander: null, plan: null });
  });
});

describe("the walking condition", () => {
  it("holds on a character's body while it walks, and stops holding when it arrives", async () => {
    const scene = structuredClone(SCENE);
    // Eyes open while walking, closed (the lid shown) while standing.
    scene.kinds!.crab = { parts: [{ shape: "sphere", size: [0.5, 0.3, 0.4] },
      { shape: "box", size: [0.2, 0.04, 0.02], at: [0, 0.3, 0.2], reactions: [{ when: ["idle", "not:walking"], do: "show" }] },
      { shape: "box", size: [0.1, 0.1, 0.1], at: [0, 0.3, 0.2], reactions: [{ when: "walking", do: "show" }] }] };
    const { HomeStage } = await import("../web/src/home/three/stage.js");
    const made = new HomeStage({} as HTMLCanvasElement, (name) => name);
    made.random = seeded(7);
    made.setScene(scene, "r1");
    made.setState(state(["idle", "day"]));
    const tomo = () => inside(made).characters.get("tomo")!;
    const step = () => inside(made).stepCharacter(tomo(), clock, 1 / 60);
    const [lid, open] = tomo().body.parts.filter((p) => p.node.reactions?.length);
    const look = () => ({ walking: tomo().walking, lid: lid.target.visible, open: open.target.visible });
    // Placed on the page: standing.
    expect(look()).toEqual({ walking: false, lid: true, open: false });
    // Its stay is over: it strolls off.
    clock = tomo().wander!.leaveAt + 0.05;
    vi.advanceTimersByTime(100_000);
    expect(tomo().plan).not.toBeNull();
    expect(look()).toEqual({ walking: true, lid: false, open: true });
    // A status update mid-walk keeps it walking.
    made.setState(state(["idle", "day"]));
    expect(look()).toEqual({ walking: true, lid: false, open: true });
    // Arrived: standing again.
    clock = tomo().start + tomo().plan!.duration + 0.01;
    step();
    expect(tomo().plan).toBeNull();
    expect(look()).toEqual({ walking: false, lid: true, open: false });
    made.dispose();
  });

  it("never holds on the room's own parts, and not under reduced motion (nothing walks)", async () => {
    const scene = structuredClone(SCENE);
    scene.objects.push({ id: "sign", shape: "box", size: [0.2, 0.2, 0.2], at: [2, 0, 2], reactions: [{ when: "walking", do: "show" }] });
    scene.kinds!.crab.parts.push({ shape: "box", size: [0.1, 0.1, 0.1], reactions: [{ when: "walking", do: "show" }] });
    const { HomeStage } = await import("../web/src/home/three/stage.js");
    const made = new HomeStage({} as HTMLCanvasElement, (name) => name);
    made.random = seeded(7);
    made.setScene(scene, "r1");
    made.setState(state(["idle", "day"]));
    const internals = inside(made);
    clock = internals.characters.get("tomo")!.wander!.leaveAt + 0.05;
    vi.advanceTimersByTime(100_000);
    expect(internals.characters.get("tomo")!.plan).not.toBeNull();
    expect(internals.built.parts.find((p) => p.node.reactions?.length)!.target.visible).toBe(false);
    expect(internals.characters.get("tomo")!.body.parts.find((p) => p.node.reactions?.length)!.target.visible).toBe(true);
    made.reducedMotion = true;
    expect(internals.characters.get("tomo")!.plan).toBeNull();
    expect(internals.characters.get("tomo")!.body.parts.find((p) => p.node.reactions?.length)!.target.visible).toBe(false);
    made.dispose();
  });
});

describe("the walking condition, not walking", () => {
  it("does not hold while a character blinks to a spot it cannot walk to, or turns on the spot", async () => {
    const scene = structuredClone(SCENE);
    scene.kinds!.crab = { parts: [{ shape: "sphere", size: [0.5, 0.3, 0.4] },
      { shape: "box", size: [0.1, 0.1, 0.1], reactions: [{ when: "walking", do: "show" }] }] };
    // A pen sealed all round: "pen" cannot be walked to, so working blinks Tomo there.
    scene.objects.push({ shape: "box", size: [1.2, 1, 0.1], at: [2, 0, 1.4] }, { shape: "box", size: [1.2, 1, 0.1], at: [2, 0, 2.6] },
      { shape: "box", size: [0.1, 1, 1.2], at: [1.4, 0, 2] }, { shape: "box", size: [0.1, 1, 1.2], at: [2.6, 0, 2] });
    scene.spots!.pen = { at: [2, 0, 2] };
    // Same place as cushion, facing the other way: by:cron only turns it round.
    scene.spots!["cushion-back"] = { at: [0, 0, 0.5], facing: 180 };
    scene.characters!.tomo = { kind: "crab", spot: "cushion", rules: [{ when: "by:cron", spot: "cushion-back" }, { when: "working", spot: "pen" }] };
    const { HomeStage } = await import("../web/src/home/three/stage.js");
    for (const [conditions, kind] of [[["working", "by:owner", "day"], "blink"], [["working", "by:cron", "day"], "turn"]] as const) {
      const made = new HomeStage({} as HTMLCanvasElement, (name) => name);
      made.setScene(scene, "r1");
      made.setState(state(["idle", "day"]));
      const tomo = () => inside(made).characters.get("tomo")!;
      const step = () => inside(made).stepCharacter(tomo(), clock, 1 / 60);
      const marker = tomo().body.parts.find((p) => p.node.reactions?.length)!;
      made.setState(state([...conditions]));
      expect(tomo().plan?.kind).toBe(kind);
      const end = tomo().start + tomo().plan!.duration;
      for (const f of [0, 0.3, 0.6, 0.9]) {
        clock = tomo().start + (end - tomo().start) * f;
        step();
        expect(tomo().walking).toBe(false);
        expect(marker.target.visible).toBe(false);
      }
      made.dispose();
    }
  });
});

describe("camera glide", () => {
  it("resetView glides smoothly to default when motion is enabled, and snaps under reduced motion", async () => {
    const { made } = await stage(false);
    const internals = inside(made);
    const initial = made.view();
    made.turn(0.5);
    expect(internals.cameraGlide).not.toBeNull();
    // Advance past the keyboard step glide so the view is away from default.
    clock += 0.25;
    internals.tick(clock * 1000);
    expect(internals.cameraGlide).toBeNull();
    expect(Math.abs(made.view().azimuth - initial.azimuth)).toBeGreaterThan(0.3);

    // Reset view starts a smooth glide rather than snapping immediately.
    made.resetView();
    expect(internals.cameraGlide).not.toBeNull();
    expect(made.isMoved()).toBe(false);
    clock += 0.16;
    internals.tick(clock * 1000);
    expect(internals.cameraGlide).not.toBeNull();
    clock += 0.2;
    internals.tick(clock * 1000);
    expect(internals.cameraGlide).toBeNull();
    expect(made.view().azimuth).toBeCloseTo(initial.azimuth, 3);
    made.dispose();

    // Under reduced motion, resetView snaps immediately with no glide.
    const reduced = await stage(true);
    const reducedInternals = inside(reduced.made);
    const reducedInitial = reduced.made.view();
    reduced.made.turn(0.5);
    expect(reducedInternals.cameraGlide).toBeNull();
    reduced.made.resetView();
    expect(reducedInternals.cameraGlide).toBeNull();
    expect(reduced.made.view().azimuth).toBeCloseTo(reducedInitial.azimuth, 3);
    reduced.made.dispose();
  });
});

describe("the view's glide after a drag", () => {
  it("lasts as long at 120 Hz as at 60 Hz: the damping each update takes scales with the frame's length", async () => {
    const { made } = await stage();
    const internals = inside(made);
    internals.fastUntil = Infinity; // drawing at full rate, as while the view glides
    let used = 0;
    internals.controls.update = () => { used = internals.controls.dampingFactor; return false; };
    const step = (seconds: number) => { clock += seconds; internals.tick(clock * 1000); return used; };
    step(1 / 60);
    const at60 = step(1 / 60);
    expect(at60).toBeCloseTo(0.12, 3);
    const at120 = step(1 / 120);
    // Two 120 Hz frames leave as much glide as one 60 Hz frame.
    expect((1 - at120) ** 2).toBeCloseTo(1 - at60, 4);
    // Between frames, the controls' own updates (one per pointer move in a drag) take the base share.
    expect(internals.controls.dampingFactor).toBe(0.12);
    made.dispose();
  });
});

describe("a resize", () => {
  it("draws the room at once (setSize clears the canvas; waiting for the next frame painted it black), not while paused", async () => {
    const { made } = await stage();
    const renderer = inside(made).renderer;
    const order: string[] = [];
    renderer.setSize = () => { order.push("size"); };
    renderer.render = () => { order.push("draw"); };
    made.resize(800, 600);
    expect(order).toEqual(["size", "draw"]);
    made.pause(); order.length = 0;
    made.resize(700, 600);
    expect(order).toEqual(["size"]);
  });
});

describe("what the room sits on", () => {
  it("the scene's backdrop, or a clear canvas the light theme's own backdrop shows through", async () => {
    const { made } = await stage();
    const scene = () => inside(made).scene;
    expect(scene().background?.getHexString()).toBe("1b1a19");
    made.setBackdrop("clear");
    expect(scene().background).toBeNull();
    made.setBackdrop("scene");
    expect(scene().background?.getHexString()).toBe("1b1a19");
    // A new scene keeps the theme's choice.
    made.setBackdrop("clear");
    made.setScene({ ...structuredClone(SCENE), room: { ...SCENE.room, backdrop: "#203040" } }, "r2");
    expect(scene().background).toBeNull();
    made.setBackdrop("scene");
    expect(scene().background?.getHexString()).toBe("203040");
    made.dispose();
  });

  it("a picture of a clear canvas is drawn on the light dusk, and the page's canvas is clear again after", async () => {
    const { made } = await stage();
    const internals = inside(made);
    const drawnOn: (string | null)[] = [];
    internals.renderer.render = () => { drawnOn.push(internals.scene.background?.getHexString() ?? null); };
    made.setBackdrop("clear");
    made.capture(1_000_000);
    expect(drawnOn).toEqual(["e4d6bf"]);
    expect(internals.scene.background).toBeNull();
    made.dispose();
  });

  it("on a tall view (a phone in portrait) the room keeps clear of the side edges", async () => {
    const { Vector3 } = await import("three");
    const { made } = await stage();
    made.resize(390, 700);
    const camera = inside(made).camera;
    camera.updateMatrixWorld();
    const [w, h, d] = SCENE.room.size;
    let widest = 0;
    for (let i = 0; i < 8; i++) {
      const p = new Vector3(i & 1 ? w / 2 + 0.1 : -w / 2 - 0.2, i & 2 ? h : -0.2, i & 4 ? d / 2 + 0.1 : -d / 2 - 0.2).project(camera);
      widest = Math.max(widest, Math.abs(p.x));
    }
    expect(widest).toBeLessThan(0.91);
    expect(widest).toBeGreaterThan(0.8);
    made.dispose();
  });
});

describe("the frame cap", () => {
  it("draws no faster than maxFps, ambient motion at half of it, and tells each frame", async () => {
    const drawnIn = async (maxFps: number, walking: boolean) => {
      const { made } = await stage();
      const frames: number[] = [];
      made.onFrame = (_cpu, since) => frames.push(since);
      made.maxFps = maxFps;
      const internals = inside(made);
      internals.drawWindows = () => true; // rain in the window: ambient motion
      internals.stepCharacter = () => walking;
      internals.fast = walking;
      // One second of a 60 Hz display.
      for (let i = 0; i < 60; i++) internals.tick(1000_000 + i * 1000 / 60);
      return frames.length;
    };
    expect(await drawnIn(Infinity, true)).toBe(60);
    expect(await drawnIn(30, true)).toBe(30);
    expect(await drawnIn(Infinity, false)).toBe(30);
    expect(await drawnIn(30, false)).toBe(15);
  });
  it("a frame timed before the last one drawn is never held back by it", async () => {
    const { made } = await stage();
    let frames = 0;
    made.onFrame = () => frames++;
    made.maxFps = 30;
    const internals = inside(made);
    internals.drawWindows = () => false; internals.stepCharacter = () => false;
    for (const time of [1000_000, 999_990, 999_980]) { internals.lastTime = 0; internals.tick(time); }
    expect(frames).toBe(3);
  });
  it("holds between moves that each come to rest (a drag under reduced motion)", async () => {
    const { made } = await stage();
    let frames = 0;
    made.onFrame = () => frames++;
    made.maxFps = 30;
    const internals = inside(made);
    internals.drawWindows = () => false; internals.stepCharacter = () => false;
    for (let i = 0; i < 60; i++) { internals.lastTime = 0; internals.tick(1000_000 + i * 1000 / 60); }
    expect(frames).toBe(30);
  });
});

describe("visitors and who else is drawn", () => {
  type Drawn = Character & { kind: string; task: string; girth: number; toGirth: number; appear: number; body: { parts: Part[] } | null; anchor: object };
  const VISITING: HomeScene = { ...structuredClone(SCENE),
    kinds: { ...SCENE.kinds, ghost: { parts: [{ shape: "cone", size: [0.3, 0.5, 0.3] }] } },
    characters: { ...structuredClone(SCENE.characters), visitors: { kind: "crab", kinds: { explore: "ghost", plan: "nobody" }, spots: ["window", "pool-side"], overflow: "desk-chair" } },
  };
  async function visited() {
    const { HomeStage } = await import("../web/src/home/three/stage.js");
    const made = new HomeStage({} as HTMLCanvasElement, (name) => name);
    made.random = seeded(7);
    made.setScene(structuredClone(VISITING), "r1");
    made.setState(state(["idle", "day"]));
    const drawn = () => inside(made).characters as unknown as Map<string, Drawn>;
    const visitors = () => [...drawn()].filter(([key]) => key.startsWith("visitor:"))
      .map(([key, c]) => [key, c.kind, c.to.map((v) => +v.toFixed(3)), c.task, +c.toGirth.toFixed(3), c.appear, c.leaving, c.body ? "body" : null, c.plan?.kind ?? null]);
    const subagents = (list: { id: string; type?: string; task?: string; fill?: number }[]) => ({ ...state(["idle", "day", "subagents"]), subagents: list });
    return { made, drawn, visitors, subagents };
  }

  it("seats visitors by their type's kind, lines the rest up at the overflow, and draws eight waiting at most", async () => {
    const { made, visitors, subagents } = await visited();
    const more = Array.from({ length: 10 }, (_, i) => ({ id: `w${i}` }));
    made.setState(subagents([{ id: "a", type: "explore", task: "look", fill: 1 }, { id: "b" }, ...more]));
    expect(visitors()).toEqual([
      ["visitor:a", "ghost", [2, 0, -2], "look", 1.55, 0, false, "body", null],
      ["visitor:b", "crab", [-2, 0, 1.5], "", 1, 0, false, "body", null],
      ...[[-1.8, -1.6], [-2.5, -1.6], [-1.1, -1.6], [-2.65, -1.6], [-0.4, -1.6], [-2.65, -1.6], [0.3, -1.6], [-2.65, -1.6]]
        .map(([x, z], i) => [`visitor:w${i}`, "crab", [x, 0, z], "", 1, 0, false, "body", null]),
    ]);
    made.dispose();
  });

  it("a kind the scene lacks has no body; a type changing kind rebuilds the visitor; one whose subagent ended leaves", async () => {
    const { made, drawn, visitors, subagents } = await visited();
    made.setState(subagents([{ id: "a", type: "plan" }, { id: "b" }]));
    expect(visitors().map((v) => [v[0], v[1], v[7]])).toEqual([["visitor:a", "nobody", null], ["visitor:b", "crab", "body"]]);
    const before = drawn().get("visitor:b")!.anchor;
    made.setState(subagents([{ id: "b", type: "explore", fill: 0.25 }]));
    expect(drawn().get("visitor:b")!.anchor).not.toBe(before);
    expect(visitors()).toEqual([
      ["visitor:a", "nobody", [2, 0, -2], "", 1, 0, true, null, null],
      ["visitor:b", "ghost", [-2, 0, 1.5], "", 1.2, 0, false, "body", null],
    ]);
    expect(drawn().get("visitor:a")!.wander).toBeNull();
    made.dispose();
  });

  it("a visitor kept gets its task and girth; at once, its girth is there and one leaving is gone from sight", async () => {
    const { made, drawn, visitors, subagents } = await visited();
    made.setState(subagents([{ id: "a" }, { id: "b" }]));
    const anchor = drawn().get("visitor:b")!.anchor;
    made.setState(subagents([{ id: "b", task: "write", fill: 1 }]), true);
    expect(drawn().get("visitor:b")!.anchor).toBe(anchor);
    expect(visitors()).toEqual([
      ["visitor:a", "crab", [2, 0, -2], "", 1, 0, true, "body", null],
      ["visitor:b", "crab", [-2, 0, 1.5], "write", 1.55, 0, false, "body", null],
    ]);
    expect(drawn().get("visitor:b")!.girth).toBeCloseTo(1.55, 6);
    made.dispose();
  });

  it("a visitor seated from the line walks there from where it waits, at a rule's pace", async () => {
    const { made, drawn, visitors, subagents } = await visited();
    made.setState(subagents([{ id: "a" }, { id: "b" }, { id: "c" }]));
    expect(drawn().get("visitor:c")!.to).toEqual([-1.8, 0, -1.6]);
    made.setState(subagents([{ id: "b" }, { id: "c" }]));
    expect(visitors().filter((v) => v[0] !== "visitor:a")).toEqual([
      ["visitor:b", "crab", [-2, 0, 1.5], "", 1, 0, false, "body", null],
      ["visitor:c", "crab", [2, 0, -2], "", 1, 0, false, "body", "walk"],
    ]);
    // A rule's pace is capped in time, as a stroll is not.
    const { WALK_MAX_DURATION } = await import("../web/src/home/walk.js");
    expect(drawn().get("visitor:c")!.plan!.duration).toBeGreaterThan(0);
    expect(drawn().get("visitor:c")!.plan!.duration).toBeLessThanOrEqual(WALK_MAX_DURATION);
    made.dispose();
  });

  it("the pet only while the status reports one", async () => {
    const { HomeStage } = await import("../web/src/home/three/stage.js");
    const scene = structuredClone(SCENE);
    scene.characters!.pet = { kind: "crab", spot: "window" };
    const made = new HomeStage({} as HTMLCanvasElement, (name) => name);
    made.random = seeded(7);
    made.setScene(scene, "r1");
    made.setState(state(["idle", "day"]));
    const drawn = () => inside(made).characters;
    expect(drawn().has("pet")).toBe(false);
    made.setState({ ...state(["idle", "day"]), hasPet: true });
    expect(drawn().get("pet")!.to).toEqual([2, 0, -2]);
    made.setState(state(["idle", "day"]));
    expect(drawn().get("pet")!.leaving).toBe(true);
    made.dispose();
  });
});

describe("drawing on while something moves", () => {
  /** Frames asked for in the last ten of `frames` drawn a tenth of a second apart, and whether the run of frames ended. */
  async function asked(scene: HomeScene, frames = 40) {
    const { HomeStage } = await import("../web/src/home/three/stage.js");
    const made = new HomeStage({} as HTMLCanvasElement, (name) => name);
    made.random = seeded(7);
    made.setScene(scene, "r1");
    made.setState(state(["idle", "day"]));
    const internals = inside(made);
    internals.stepCharacter = () => false; internals.drawWindows = () => false;
    let count = 0;
    vi.stubGlobal("requestAnimationFrame", () => { count++; return 1; });
    for (let i = 0; i < frames; i++) { if (i === frames - 10) count = 0; internals.tick(1000_000 + i * 100); }
    made.dispose();
    return { count, ended: internals.lastTime === 0 };
  }
  const spinning = [{ when: "idle", do: "spin" }] as NonNullable<HomeScene["objects"][number]["reactions"]>;

  it("asks for each next frame while a part of the room or of a body spins, and none once all is at rest", async () => {
    expect(await asked(structuredClone(SCENE))).toEqual({ count: 0, ended: true });
    const room = structuredClone(SCENE);
    room.objects[0].reactions = spinning;
    expect(await asked(room)).toEqual({ count: 10, ended: false });
    const body = structuredClone(SCENE);
    body.kinds!.crab.parts[0].reactions = spinning;
    expect(await asked(body)).toEqual({ count: 10, ended: false });
  });
  it("a gliding view holds full rate a tenth of a second past its last move", async () => {
    const { made } = await stage();
    const internals = inside(made);
    internals.stepCharacter = () => false; internals.drawWindows = () => false;
    internals.controls.update = () => true;
    internals.tick(2000_000);
    expect(internals.fastUntil).toBeCloseTo(2000.1, 6);
    expect(internals.lastTime).toBe(2000);
    made.dispose();
  });
});

describe("insets", () => {
  it("frames the room in what they leave, as a canvas of that size would, and draws to the canvas's own edges", async () => {
    const { Vector3 } = await import("three");
    const { made } = await stage();
    const internals = inside(made);
    const corner = () => { internals.camera.updateMatrixWorld(); return new Vector3(3, 0, 3).project(internals.camera); };
    made.resize(390, 570);
    const small = corner(), distance = internals.distance;
    made.resize(390, 700);
    made.setInsets({ top: 50, right: 0, bottom: 80, left: 0 });
    expect(internals.distance).toBeCloseTo(distance, 5);
    const large = corner();
    const px = (ndc: number, side: number) => (1 - ndc) / 2 * side;
    expect(px(large.y, 700)).toBeCloseTo(50 + px(small.y, 570), 3);
    expect(large.x).toBeCloseTo(small.x, 5);
    made.setInsets({ top: 0, right: 0, bottom: 0, left: 0 });
    expect(internals.camera.view?.enabled ?? false).toBe(false);
  });
  it("from the sides too, and pans by what they leave", async () => {
    const { Vector3 } = await import("three");
    const { made } = await stage();
    const internals = inside(made);
    const x = () => { internals.camera.updateMatrixWorld(); return (new Vector3(3, 0, 3).project(internals.camera).x + 1) / 2; };
    made.resize(500, 400);
    const small = x() * 500;
    made.resize(700, 800);
    made.setInsets({ top: 0, right: 60, bottom: 400, left: 140 });
    expect(x() * 700).toBeCloseTo(140 + small, 3);
    expect(internals.controls.panSpeed).toBeCloseTo(2, 5);
  });
});
