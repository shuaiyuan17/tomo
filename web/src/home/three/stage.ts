import { Color, DirectionalLight, Group, HemisphereLight, MathUtils, Mesh, PCFSoftShadowMap, PerspectiveCamera, PointLight, Scene, Spherical, Vector3, WebGLRenderer, type Object3D } from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { HomeMover, HomeScene } from "../../../../src/home/scene.js";
import type { HomeSubagent } from "../../../../src/home/status.js";
import { bodyConditions, fillSign, girth, holds, partEffects, seatVisitors, visitorKind, type Conditions, type SignValues, type Vec3 } from "../evaluate.js";
import { MAX_WAITING_DRAWN, waitingPosition } from "../../../../src/home/waiting.js";
import { layoutKind, layoutScene } from "../layout.js";
import { buildNodes, redrawSigns, retarget, signPixels, signScaleFor, stepPart, updateSigns, type Built } from "./build.js";
import { Resources, SIGN_FONT, type LoadedModel } from "./resources.js";
import type { SceneModels } from "../layout.js";
import { listedPictures, loadPicture } from "../picture-source.js";
import { drawSky } from "./sky-canvas.js";
import { skyLight, skyMoves, type Sky } from "../sky.js";
import { base64Bytes } from "../snapshot.js";
import { movingAt, planMove, poseAt, smooth, type WalkPlan, type WalkPose } from "../walk.js";
import { placeScene, type Placement } from "../../../../src/home/geometry.js";
import { buildNavGrid, findRoute, type NavGrid, type WalkerSize } from "../../../../src/home/nav.js";
import { moversOf, walkerOf, type Mover } from "../../../../src/home/reach.js";
import { DEFAULT_BACKDROP, WALK_RULE_FACTOR, WALK_SPEED_DEFAULT } from "../contract.js";
import { placeCharacter, wanders, type Placing, type Random, type WanderState } from "../wander.js";

/** The room as three.js draws it: renders only while something changes or moves, never while paused; `dispose` releases everything. */

export interface StageState { conditions: Conditions; values: SignValues; subagents: HomeSubagent[]; fill?: number; hasPet: boolean; sky: Sky }

/** Radians around the room (0 = straight on): the default framing fits the room from anywhere between MIN and MAX. */
const AZIMUTH_MIN = 0.05, AZIMUTH_MAX = 1.45, AZIMUTH_DEFAULT = 0.72;
const ELEVATION_MIN = 10 * Math.PI / 180, ELEVATION_MAX = 85 * Math.PI / 180;
/** A multiple of the default distance. */
const ZOOM_OUT_MAX = 1.8;
/** The target may wander a quarter of the room from its centre; the camera stays outside the walls. */
function viewLimits(size: readonly [number, number, number], distance: number): { minDistance: number; maxDistance: number; maxTargetRadius: number } {
  const [w, , d] = size;
  const maxTargetRadius = Math.max(w, d) / 4;
  const minDistance = Math.min(distance, Math.hypot(w, d) / 2 + maxTargetRadius + 0.3);
  return { minDistance, maxDistance: distance * ZOOM_OUT_MAX, maxTargetRadius };
}
export interface StageView { distance: number; azimuth: number; elevation: number; target: Vec3 }
/** Steeper on a tall view, so a phone in portrait sees the room fill its height, not a strip. */
function elevationFor(aspect: number): number {
  const t = Math.min(1, Math.max(0, (1.1 - aspect) / 0.45));
  return 0.5 + t * 0.55;
}
/** In normalised device coordinates (1 = the edge); more air on a tall view, so a wall never touches the edge. */
function frameMargins(aspect: number): { x: number; y: number } {
  return { x: aspect < 0.8 ? 0.9 : 0.97, y: 0.94 };
}
/** Behind a capture of the room when the canvas is clear (the light theme). */
const CAPTURE_BACKDROP_LIGHT = "#e4d6bf";
const FOV = 36;
const GLOW_LIGHTS = 2;
const RAD = Math.PI / 180;
const RESET_GLIDE_S = 0.32;
const STEP_GLIDE_S = 0.16;
/** The share of the view's remaining glide spent per 1/60 s frame after a drag lets go. */
const DAMPING_PER_60HZ_FRAME = 0.12;

interface CameraGlide {
  fromTarget: Vec3; toTarget: Vec3;
  /** [radius, theta (azimuth), phi (polar)] */
  from: [number, number, number]; to: [number, number, number];
  start: number; duration: number;
}
/**
 * Whether a frame at `now` (seconds) comes sooner than `cap` allows after the last one of this run of frames, or,
 * with a set `maxFps`, sooner than that after the last one drawn at all: a view turned with no glide (reduced
 * motion) comes to rest between two moves of the finger, and a set cap holds there too.
 */
function frameTooSoon(now: number, lastTime: number, drawnAt: number, cap: number, maxFps: number): boolean {
  if (lastTime && now - lastTime < 1 / cap - 0.004) return true;
  return Number.isFinite(maxFps) && now >= drawnAt && now - drawnAt < 1 / maxFps - 0.004;
}
function shortestAngle(from: number, to: number): number {
  const d = MathUtils.euclideanModulo(to - from + Math.PI, Math.PI * 2) - Math.PI;
  return d === -Math.PI ? Math.PI : d;
}

interface Character {
  key: string; kind: string; anchor: Group; body: Built | null;
  walker: WalkerSize;
  to: Vec3; toYaw: number;
  /** Null when standing at `to`. */
  plan: WalkPlan | null; start: number;
  spot?: string; by?: Placing["by"]; wander: WanderState | null;
  /** Whether its body's reactions were last aimed while walking (walk.ts movingAt). */
  walking: boolean;
  appear: number; leaving: boolean; task: string;
  girth: number; toGirth: number;
}

/** Where one character should be after a placing, and how it gets there. */
interface Want {
  kind: string; at: Vec3; facing: number; task: string; walker: WalkerSize; girth?: number;
  spot?: string; by?: Placing["by"]; wander?: WanderState | null; speed?: number; plan?: WalkPlan;
}
function spotNamed(home: HomeScene, name: string | undefined) { return name ? (home.spots ?? {})[name] : undefined; }

export class HomeStage {
  readonly renderer: WebGLRenderer;
  private scene = new Scene();
  private camera = new PerspectiveCamera(FOV, 1, 0.1, 200);
  private hemi = new HemisphereLight("#fff4e0", "#5b4a3a", 2);
  private sun = new DirectionalLight("#ffffff", 2);
  private glowLights: PointLight[] = [];
  private resources: Resources | null = null;
  private world: Group | null = null;
  private built: Built | null = null;
  private signScale = 1;
  private home: HomeScene | null = null;
  private characters = new Map<string, Character>();
  /** Per walker size, built when first needed, kept until the scene changes. */
  private grids = new Map<WalkerSize, NavGrid | null>();
  private placement: Placement | null = null;
  private seats = new Map<string, number>();
  private walkable = new Map<string, boolean>();
  private wanderTimer: ReturnType<typeof setTimeout> | null = null;
  random: Random = Math.random;
  private state: StageState | null = null;
  private light = { hemi: 2, sun: 2, color: new Color("#fff6ea") };
  private skyDrawnAt = -1;
  private backdrop: "scene" | "clear" = "scene";
  private frame = 0;
  private lastTime = 0;
  /** Draw every frame (something walks) / until then (the owner is turning the view). */
  private fast = false;
  private fastUntil = 0;
  private paused = false;
  private disposed = false;
  /** The models the scene draws (none without a `modelSource`). */
  private models: SceneModels = {};
  private distance = 12;
  private elevation = 0.5;
  private center = new Vector3();
  private size: [number, number, number] = [6, 3, 6];
  private readonly controls: OrbitControls;
  /** The owner moved the view: a resize keeps it (within the new limits) instead of reframing. */
  private moved = false;
  private held = false;
  /** Cancelled on pointer drag. */
  private cameraGlide: CameraGlide | null = null;
  private scratchVec = new Vector3();
  private scratchColor = new Color();
  private width = 1;
  private height = 1;
  /** CSS px the room is framed inside; the canvas still draws under them (an app's controls lie there). */
  private insets = { top: 0, right: 0, bottom: 0, left: 0 };
  private reduced = false;
  onView: ((view: StageView) => void) | undefined;
  /** CPU ms of the frame, and ms since the one before (0 after a rest). */
  onFrame: ((cpuMs: number, sinceLastMs: number) => void) | undefined;
  /** A phone saving power; ambient motion then goes at half of it. */
  maxFps = Infinity;
  get reducedMotion(): boolean { return this.reduced; }
  /** The view stops where the owner lets go (no inertia). */
  set reducedMotion(value: boolean) {
    const changed = value !== this.reduced;
    this.reduced = value; this.controls.enableDamping = !value;
    // Wandering stops (it stands at its spot at once) or starts again.
    if (changed && this.state && this.home && this.built) { this.placeCharacters(this.state, false); this.invalidate(); }
  }

  /**
   * `assetUrl`: the embedded page is handed its pictures, so one may arrive later.
   * `modelSource`: where a model's objects come from; without one (the embedded page) models are left out.
   * `pictureSource`: the room's kept pictures, by name and version; without one each picture is loaded from `assetUrl`.
   */
  constructor(canvas: HTMLCanvasElement, private readonly assetUrl: (name: string, revision: string) => string | Promise<string>,
    private readonly modelSource?: (name: string, version: string) => Promise<LoadedModel>,
    private readonly pictureSource?: (name: string, version: string) => Promise<HTMLCanvasElement>) {
    // Throws without WebGL: the caller says so in words.
    // alpha: the light theme shows the page's own backdrop through a clear canvas (setBackdrop).
    this.renderer = new WebGLRenderer({ canvas, antialias: true, powerPreference: "low-power", alpha: true });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = PCFSoftShadowMap;
    // touch-action: none on the canvas, so a gesture on the room never scrolls the page.
    this.controls = new OrbitControls(this.camera, canvas);
    Object.assign(this.controls, { enableDamping: true, dampingFactor: DAMPING_PER_60HZ_FRAME, zoomSpeed: 0.8, rotateSpeed: 0.8,
      minPolarAngle: Math.PI / 2 - ELEVATION_MAX, maxPolarAngle: Math.PI / 2 - ELEVATION_MIN });
    this.controls.addEventListener("start", () => { this.held = true; this.cameraGlide = null; });
    this.controls.addEventListener("end", () => { this.held = false; });
    this.controls.addEventListener("change", () => { if (this.held) this.moved = true; this.invalidate(); this.tellView(); });
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(1024, 1024);
    this.sun.shadow.bias = -0.0005;
    this.sun.shadow.normalBias = 0.02;
    this.scene.add(this.hemi, this.sun, this.sun.target);
    // A fixed pool: adding or removing lights would recompile every material.
    for (let i = 0; i < GLOW_LIGHTS; i++) { const light = new PointLight("#ffffff", 0, 3.5, 1.6); this.glowLights.push(light); this.scene.add(light); }
    document.fonts?.load(`600 32px ${SIGN_FONT}`).then(() => { if (this.built && !this.disposed) { redrawSigns(this.allSigns()); this.invalidate(); } }, () => {});
  }

  /** A new scene: everything is built again (characters start where they belong, without walking there). */
  /** `pictures`: the pictures that can be used, each with its version; one not listed keeps an empty panel. Not given (the embedded page): every picture is asked for. */
  setScene(home: HomeScene, revision: string, models: SceneModels = {}, pictures?: Readonly<Record<string, string>>): void {
    this.clearWorld();
    this.home = home;
    this.models = this.modelSource ? models : {};
    this.grids.clear(); this.placement = null; this.walkable.clear();
    const source = this.modelSource, drawn = this.models;
    this.resources = new Resources((name) => this.assetUrl(name, revision), () => this.invalidate(), source ? (name) => source(name, drawn[name]?.version ?? "") : undefined,
      listedPictures(pictures, this.pictureSource ?? ((name, version) => Promise.resolve(this.assetUrl(name, version)).then(loadPicture))));
    const layout = layoutScene(home, undefined, this.models);
    const [w, h, d] = home.room.size;
    this.world = new Group();
    this.world.add(this.roomShell(w, h, d));
    // Characters' bodies count toward the sign budget roughly as one visitor per seat.
    this.signScale = signScaleFor(signPixels(layout.roots) * 1.5);
    this.built = buildNodes(layout.roots, this.resources, this.signScale);
    this.world.add(this.built.root);
    this.scene.add(this.world);
    this.applyBackdrop();
    const light = home.light ?? {};
    const level = light.level ?? 0.6;
    // The scene's own light; the sky outside then dims and tints it a little (applySky).
    this.light = { hemi: 0.9 + level * 1.6, sun: 0.6 + level * 2.2, color: new Color(light.color ?? "#fff6ea") };
    this.applySky();
    const angle = (light.angle ?? 35) * RAD, reach = Math.max(w, d) * 1.1 + 4;
    this.sun.position.set(Math.sin(angle) * reach, h + reach * 0.9, Math.cos(angle) * reach);
    const half = Math.hypot(w, d) / 2 + 1;
    Object.assign(this.sun.shadow.camera, { left: -half, right: half, top: half, bottom: -half, near: 0.5, far: reach * 3 + h });
    this.sun.shadow.camera.updateProjectionMatrix();
    this.sun.shadow.needsUpdate = true;
    this.size = [w, h, d];
    this.center.set(0, h * 0.28, 0);
    this.fit();
    if (this.state) this.setState(this.state, true);
    this.invalidate();
  }

  /**
   * The theme's say on what the room sits on: "scene" draws the scene's own backdrop (the dark
   * theme), "clear" leaves the canvas clear so the page's light backdrop shows through. The room's
   * light, lamps and night are the scene's and the sky's either way.
   */
  setBackdrop(mode: "scene" | "clear"): void {
    if (mode === this.backdrop) return;
    this.backdrop = mode;
    this.applyBackdrop();
    this.invalidate();
  }
  private applyBackdrop(): void {
    this.scene.background = this.backdrop === "clear" ? null : new Color(this.home?.room.backdrop ?? DEFAULT_BACKDROP);
  }

  private roomShell(w: number, h: number, d: number): Object3D {
    const room = this.home!.room, resources = this.resources!;
    const shell = new Group();
    const slab = (size: Vec3, at: Vec3, color: string) => {
      const mesh = new Mesh(resources.geometry("box"), resources.shared(color));
      mesh.scale.set(...size); mesh.position.set(...at); mesh.receiveShadow = true; mesh.castShadow = true; shell.add(mesh);
    };
    const side = "#" + new Color(room.walls).multiplyScalar(0.9).getHexString();
    slab([w + 0.2, 0.2, d + 0.2], [-0.1, -0.2, -0.1], room.floor);
    slab([w + 0.2, h, 0.2], [-0.1, 0, -d / 2 - 0.1], room.walls);
    slab([0.2, h, d], [-w / 2 - 0.1, 0, 0], side);
    return shell;
  }

  /** What holds now: reactions retarget, signs redraw, characters head for their spots. */
  setState(state: StageState, immediate = false): void {
    this.state = state;
    if (!this.home || !this.built) return;
    for (const part of this.built.parts) retarget(part, partEffects(part.node.reactions, state.conditions));
    this.placeCharacters(state, immediate);
    for (const character of this.characters.values()) this.aimBody(character, true);
    updateSigns(this.built.signs, (sign) => fillSign(sign.node.sign!, state.values));
    this.applySky();
    this.drawWindows(this.now(), true);
    for (const character of this.characters.values()) if (character.body) updateSigns(character.body.signs, (sign) => fillSign(sign.node.sign!, { ...state.values, task: character.task }));
    if (immediate || this.reducedMotion) for (const part of this.allParts()) stepPart(part, 1, this.now(), true);
    this.invalidate();
  }

  private placeCharacters(state: StageState, immediate: boolean): void {
    const home = this.home!;
    const wanted = new Map<string, Want>();
    const now = this.now();
    this.placeVisitors(state, wanted);
    // Tomo, the pet and the others: a rule's spot, a wander spot, or their own (wander.ts).
    const movers = moversOf(home).filter(([key]) => key !== "pet" || state.hasPet);
    this.reserveFixedSpots(movers, state, wanted);
    for (const [key, who] of movers) this.placeMover(key, who, state, now, wanted);
    for (const [key] of movers) wanted.delete(`reserved:${key}`);

    for (const [key, character] of this.characters) if (!wanted.has(key) && !character.leaving) { character.leaving = true; character.wander = null; if (immediate) character.appear = 0; }
    for (const [key, want] of wanted) {
      let character = this.characters.get(key);
      if (character && character.kind !== want.kind) { this.dropCharacter(character); character = undefined; }
      if (character) this.sendCharacter(character, want, now, immediate);
      else this.addCharacter(key, want, now, immediate);
    }
    this.scheduleWander();
  }

  /** A visitor per seated subagent, then those waiting lined up at the overflow (MAX_WAITING_DRAWN of them at most). */
  private placeVisitors(state: StageState, wanted: Map<string, Want>): void {
    const home = this.home!, visitors = home.characters?.visitors;
    if (!visitors) return;
    const walker = walkerOf("visitors", home);
    const seating = seatVisitors(state.subagents, visitors.spots.length, this.seats);
    this.seats = seating.seated;
    const overflow = spotNamed(home, visitors.overflow);
    for (const sub of state.subagents) {
      const kind = visitorKind(visitors, sub.type);
      const seat = seating.seated.get(sub.id);
      const waitingIndex = seating.waiting.indexOf(sub.id);
      const spot = seat !== undefined ? spotNamed(home, visitors.spots[seat]) : undefined;
      if (spot) wanted.set(`visitor:${sub.id}`, { kind, at: spot.at, facing: spot.facing ?? 0, task: sub.task ?? "", walker, girth: girth(sub.fill, "visitor") });
      else if (overflow && waitingIndex >= 0 && waitingIndex < MAX_WAITING_DRAWN)
        wanted.set(`visitor:${sub.id}`, { kind, at: waitingPosition(overflow, waitingIndex, home.room.size), facing: overflow.facing ?? 0, task: sub.task ?? "", walker, girth: girth(sub.fill, "visitor") });
    }
  }

  /**
   * Where each mover's rules put it without any dice (a rule's spot, or its own when it will not wander), held as
   * `reserved:<key>`: no random pick may land there, whoever is placed first.
   */
  private reserveFixedSpots(movers: ReadonlyArray<[Mover, HomeMover]>, state: StageState, wanted: Map<string, Want>): void {
    const home = this.home!;
    for (const [key, who] of movers) {
      const rule = who.rules?.find((r) => holds(r.when, state.conditions));
      const fixed = rule ? rule.spot : wanders(who, state.conditions, { tomo: key === "tomo", reduced: this.reducedMotion }) ? undefined : who.spot;
      const at = spotNamed(home, fixed)?.at;
      if (at) wanted.set(`reserved:${key}`, { kind: "", at, facing: 0, task: "", walker: walkerOf(key, home) });
    }
  }

  /** Where one mover goes (wander.ts), with the stroll there planned now when it wanders: it stays once it has arrived. */
  private placeMover(key: Mover, who: HomeMover, state: StageState, now: number, wanted: Map<string, Want>): void {
    const home = this.home!, spots = home.spots ?? {};
    const existing = this.characters.get(key);
    const walker = walkerOf(key, home), speed = who.walk?.speed ?? WALK_SPEED_DEFAULT;
    let stroll: WalkPlan | undefined;
    const placing = placeCharacter(who, state.conditions, existing?.wander ?? null, now, this.random, {
      tomo: key === "tomo", reduced: this.reducedMotion, at: existing?.spot, hold: this.paused,
      allowed: (from, to) => this.canWander(key, walker, from, to, wanted),
      travel: (_from, to) => {
        const target = spots[to];
        if (!existing || !target) return 0;
        const here = this.pose(existing, now);
        stroll = planMove(this.grid(walker), here.position, target.at, here.yaw, (target.facing ?? 0) * RAD, { speed, maxDuration: Infinity, fade: here.fade, bob: here.bob });
        return stroll.duration;
      },
    });
    const spot = spotNamed(home, placing.spot) ?? spotNamed(home, who.spot);
    if (spot) wanted.set(key, { kind: who.kind, at: spot.at, facing: spot.facing ?? 0, task: "", walker, girth: key === "tomo" ? girth(state.fill, "tomo") : 1, spot: placing.spot, by: placing.by, wander: placing.wander, speed, plan: stroll });
  }

  /** A character new to the room: built where it belongs, fading in unless `immediate`. */
  private addCharacter(key: string, want: Want, now: number, immediate: boolean): void {
    const to: Vec3 = [...want.at], yaw = want.facing * RAD;
    const character: Character = { key, kind: want.kind, anchor: new Group(), body: null, walker: want.walker, to, toYaw: yaw, plan: null, start: now,
      spot: want.spot, by: want.by, wander: want.wander ?? null, walking: false, appear: immediate ? 1 : 0, leaving: false, task: want.task,
      girth: want.girth ?? 1, toGirth: want.girth ?? 1 };
    const node = layoutKind(this.home!, want.kind, key, undefined, this.models);
    if (node) {
      character.body = buildNodes([node], this.resources!, this.signScale);
      character.anchor.add(character.body.root);
      this.aimBody(character, true);
    }
    character.anchor.position.set(...to); character.anchor.rotation.y = yaw;
    this.world!.add(character.anchor);
    this.characters.set(key, character);
  }

  /** A character already in the room: kept, and sent on its way when where it should be has changed. */
  private sendCharacter(character: Character, want: Want, now: number, immediate: boolean): void {
    const to: Vec3 = [...want.at], yaw = want.facing * RAD;
    character.leaving = false; character.task = want.task;
    character.toGirth = want.girth ?? 1;
    if (immediate) character.girth = character.toGirth;
    // A rule taking over a stroll goes at once, at a rule's pace, even to the same spot.
    const hurried = want.by !== undefined && want.by !== "wander" && character.by === "wander" && character.plan !== null;
    character.spot = want.spot; character.by = want.by; character.wander = want.wander ?? null;
    const [ox, oy, oz] = character.to;
    if (hurried || Math.hypot(ox - to[0], oy - to[1], oz - to[2]) > 0.001 || Math.abs(character.toYaw - yaw) > 0.001) {
      // From wherever it has got to (mid-walk, mid-hop, half faded), round the furniture; reduced motion goes straight there.
      // A stroll goes at the character's own speed, however long it takes; anything else half as fast again, and in a few seconds at most.
      const here = this.pose(character, now);
      const pace = want.by === "wander" ? { speed: want.speed, maxDuration: Infinity } : { speed: want.speed !== undefined ? want.speed * WALK_RULE_FACTOR : undefined };
      const plan = immediate || this.reducedMotion ? null : want.plan ?? planMove(this.grid(character.walker), here.position, to, here.yaw, yaw, { ...pace, fade: here.fade, bob: here.bob });
      character.to = to; character.toYaw = yaw; character.start = now;
      character.plan = plan && plan.duration > 0 ? plan : null;
      this.aimBody(character);
    }
  }

  /**
   * Aims a character's body reactions at what holds for it: the stage's
   * conditions, and `walking` while it walks or hops (not while it turns on
   * the spot, blinks or stands). Only when that changed, unless `always`.
   */
  private aimBody(character: Character, always = false, now = this.now()): void {
    const walking = movingAt(character.plan, now - character.start);
    if (!always && walking === character.walking) return;
    character.walking = walking;
    if (!character.body || !this.state) return;
    const conditions = bodyConditions(this.state.conditions, walking);
    for (const part of character.body.parts) retarget(part, partEffects(part.node.reactions, conditions));
  }

  /**
   * Whether `key` may wander from spot `from` to spot `to`: it can walk
   * there (no fading in and out on a stroll), and no other character is
   * there or heading there.
   */
  private canWander(key: string, walker: WalkerSize, from: string, to: string, wanted: ReadonlyMap<string, { at: Vec3 }>): boolean {
    const spots = this.home?.spots ?? {};
    const a = spots[from]?.at, b = spots[to]?.at;
    if (!a || !b) return false;
    const near = (p: Vec3) => Math.hypot(p[0] - b[0], p[1] - b[1], p[2] - b[2]) < 0.05;
    for (const [other, want] of wanted) if (other !== key && other !== `reserved:${key}` && near(want.at)) return false;
    for (const [other, character] of this.characters) if (other !== key && !character.leaving && !wanted.has(other) && near(character.to)) return false;
    if (from === to) return true;
    const cacheKey = `${walker.radius}/${walker.headroom}/${from}/${to}`;
    let ok = this.walkable.get(cacheKey);
    if (ok === undefined) {
      const grid = this.grid(walker);
      ok = !!grid && findRoute(grid, a, b).ok;
      this.walkable.set(cacheKey, ok);
    }
    return ok;
  }

  /** Wakes the stage when the next wander's stay is over. Not while paused: resume takes the step that is due. */
  private scheduleWander(): void {
    if (this.wanderTimer) clearTimeout(this.wanderTimer);
    this.wanderTimer = null;
    if (this.disposed || this.paused) return;
    let next = Infinity;
    for (const character of this.characters.values()) if (character.wander && !character.leaving) next = Math.min(next, character.wander.leaveAt);
    if (!Number.isFinite(next)) return;
    this.wanderTimer = setTimeout(() => { this.wanderTimer = null; this.wanderNow(); }, Math.max(0, next - this.now()) * 1000 + 20);
  }
  /** The next step of every wander that is due: from where it is now, nothing missed is played back. */
  private wanderNow(): void {
    if (this.paused || !this.state || !this.home || !this.built || this.disposed) return;
    this.placeCharacters(this.state, false);
    this.invalidate();
  }

  /** The way round the furniture for a walker of this size, built once per scene (null if the scene defeats it: then it blinks). */
  private grid(walker: WalkerSize): NavGrid | null {
    if (!this.home) return null;
    if (!this.grids.has(walker)) {
      try {
        this.placement ??= placeScene(this.home, new Map(Object.entries(this.models)));
        this.grids.set(walker, buildNavGrid(this.home, { walker, placement: this.placement }));
      } catch { this.grids.set(walker, null); }
    }
    return this.grids.get(walker) ?? null;
  }

  /** Where a character is at `now`: along its move, or standing at its spot. */
  private pose(character: Character, now: number): WalkPose {
    return character.plan ? poseAt(character.plan, now - character.start) : { position: [...character.to], bob: 0, yaw: character.toYaw, fade: 1 };
  }

  private dropCharacter(character: Character): void {
    this.world?.remove(character.anchor);
    if (character.body) this.resources?.release(character.body.owned);
    this.characters.delete(character.key);
  }

  /** One frame of a character: walking its way round the furniture (walk.ts), turning, appearing or leaving. */
  private stepCharacter(character: Character, now: number, dt: number): boolean {
    const reduced = this.reducedMotion;
    let busy = false;
    const goal = character.leaving ? 0 : 1;
    character.appear = reduced ? goal : character.appear + Math.sign(goal - character.appear) * Math.min(Math.abs(goal - character.appear), dt * 4);
    if (character.appear !== goal) busy = true;
    if (character.leaving && character.appear === 0) { this.dropCharacter(character); return false; }
    // Reduced motion (even switched on mid-walk) is there at once.
    if (character.plan && (reduced || now - character.start >= character.plan.duration)) character.plan = null;
    if (character.plan) busy = true;
    // Started or stopped walking (arrived, or only the arrival turn or a fade is left): `walking` follows on its body.
    if (character.walking !== movingAt(character.plan, now - character.start)) { this.aimBody(character, false, now); busy = true; }
    const pose = this.pose(character, now);
    const s = smooth(Math.min(1, character.appear)) * pose.fade;
    // Rounder rather than taller, as its context fills; thinner again after a compaction.
    const grow = character.toGirth - character.girth;
    if (reduced || Math.abs(grow) < 0.002) character.girth = character.toGirth;
    else { character.girth += grow * (1 - Math.exp(-dt * 5)); busy = true; }
    const wide = (0.6 + 0.4 * s) * character.girth;
    character.anchor.scale.set(wide, s * (1 + (character.girth - 1) * 0.4), wide);
    character.anchor.visible = s > 0.01;
    character.anchor.position.set(pose.position[0], pose.position[1] + pose.bob, pose.position[2]);
    character.anchor.rotation.y = pose.yaw;
    return busy;
  }

  private allParts() { return [...(this.built?.parts ?? []), ...[...this.characters.values()].flatMap((c) => c.body?.parts ?? [])]; }
  private allSigns() { return [...(this.built?.signs ?? []), ...[...this.characters.values()].flatMap((c) => c.body?.signs ?? [])]; }
  private now() { return performance.now() / 1000; }

  /** Night and heavy weather dim the scene's light and cool it, a little. */
  private applySky(): void {
    const sky = this.state?.sky;
    const { factor, tint, tintAmount } = sky ? skyLight(sky) : { factor: 1, tint: "#ffffff", tintAmount: 0 };
    this.hemi.intensity = this.light.hemi * (0.35 + 0.65 * factor);
    this.sun.intensity = this.light.sun * factor;
    this.scratchColor.set(tint);
    this.sun.color.copy(this.light.color).lerp(this.scratchColor, tintAmount);
    this.hemi.color.set("#fff4e0").lerp(this.scratchColor, tintAmount * 0.8);
  }
  /** Redraws the windows' sky: when it changed, and at ~15 fps while its weather moves (never with reduced motion). */
  private drawWindows(now: number, changed = false): boolean {
    const windows = this.built?.windows ?? [];
    const sky = this.state?.sky;
    if (!windows.length || !sky) return false;
    const moving = skyMoves(sky) && !this.reducedMotion;
    if (changed || (moving && now - this.skyDrawnAt >= 1 / 15)) {
      this.skyDrawnAt = now;
      const t = moving ? now : 0;
      for (const window of windows) {
        const context = window.canvas.getContext("2d");
        if (context) { drawSky(context, window.canvas.width, window.canvas.height, sky, t); window.texture.needsUpdate = true; }
      }
    }
    return moving;
  }

  /** The first glowing parts light their surroundings a little (a lamp warms the desk). */
  private placeGlowLights(): void {
    let used = 0;
    const apply = (parts?: Built["parts"]) => {
      if (!parts) return;
      for (const part of parts) {
        const light = this.glowLights[used];
        if (!light) return;
        if (part.weights.glow <= 0 || !part.motion.visible) continue;
        used++;
        const { min, max } = part.node.box;
        // The box is in the motion frame, its scale already applied.
        part.motion.localToWorld(this.scratchVec.set((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2 + 0.05));
        light.position.copy(this.scratchVec);
        light.color.copy(part.last.glow ?? part.meshes[0]?.base ?? this.scratchColor.set("#ffffff"));
        light.intensity = part.weights.glow * 1.4;
      }
    };
    apply(this.built?.parts);
    for (const character of this.characters.values()) { if (used >= GLOW_LIGHTS) break; apply(character.body?.parts); }
    for (const light of this.glowLights.slice(used)) light.intensity = 0;
  }

  resize(width: number, height: number): void {
    this.width = Math.max(1, width); this.height = Math.max(1, height);
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.renderer.setSize(this.width, this.height, false);
    this.frameView();
    this.fit();
    // Draw now, not on the next frame: setSize clears the canvas, and the observer that calls this runs
    // after this frame's animation callbacks but before its paint. Waiting would paint the room black for
    // a frame on every resize, and for the whole of a side panel's slide (which resizes it each frame).
    if (!this.paused) this.redraw();
    this.invalidate();
  }

  /** Frames the room inside these edges of the canvas, which still draws to its own. */
  setInsets(insets: { top: number; right: number; bottom: number; left: number }): void {
    const { top, right, bottom, left } = this.insets;
    if (top === insets.top && right === insets.right && bottom === insets.bottom && left === insets.left) return;
    this.insets = { ...insets };
    this.frameView();
    this.fit();
    this.invalidate();
  }
  /** The room as it stands, at once, paused or not (an app may show it while it holds it still). */
  redraw(): void {
    if (this.home && !this.disposed) this.renderer.render(this.scene, this.camera);
  }
  /** The part of the canvas inside the insets. */
  private inner(): { width: number; height: number } {
    return { width: Math.max(1, this.width - this.insets.left - this.insets.right), height: Math.max(1, this.height - this.insets.top - this.insets.bottom) };
  }
  /** The camera looks at the inner part; the canvas around it shows what lies beyond its edges. */
  private frameView(): void {
    const { width, height } = this.inner(), { top, left } = this.insets;
    this.camera.aspect = width / height;
    if (width === this.width && height === this.height) this.camera.clearViewOffset();
    else this.camera.setViewOffset(width, height, -left, -top, this.width, this.height);
    this.camera.updateProjectionMatrix();
    // The controls measure a pan against the whole canvas: the room stays under the fingers.
    this.controls.panSpeed = this.height / height;
  }

  /**
   * The default view: far enough that the whole room fits from every angle
   * between AZIMUTH_MIN and AZIMUTH_MAX. Then the owner's limits around it;
   * a view the owner moved is kept (clamped to them), else it is the default.
   */
  private fit(): void {
    if (!this.home) return;
    const [w, h, d] = this.size;
    const inner = this.inner(), aspect = inner.width / inner.height;
    this.elevation = elevationFor(aspect);
    const margin = frameMargins(aspect);
    // Measured on the inner part alone: without the canvas around it.
    this.camera.clearViewOffset();
    const kept = { position: this.camera.position.clone(), target: this.controls.target.clone() };
    const corners: Vector3[] = [];
    for (let i = 0; i < 8; i++) corners.push(new Vector3(i & 1 ? w / 2 + 0.1 : -w / 2 - 0.2, i & 2 ? h : -0.2, i & 4 ? d / 2 + 0.1 : -d / 2 - 0.2));
    let distance = 4;
    for (const azimuth of [AZIMUTH_MIN, AZIMUTH_DEFAULT, AZIMUTH_MAX, (AZIMUTH_MIN + AZIMUTH_DEFAULT) / 2, (AZIMUTH_DEFAULT + AZIMUTH_MAX) / 2]) {
      let low = 2, high = 120;
      for (let i = 0; i < 24; i++) {
        const mid = (low + high) / 2;
        this.place(this.center, azimuth, this.elevation, mid);
        const fits = corners.every((corner) => { const p = corner.clone().project(this.camera); return Math.abs(p.x) < margin.x && Math.abs(p.y) < margin.y && p.z < 1; });
        if (fits) high = mid; else low = mid;
      }
      distance = Math.max(distance, high);
    }
    this.frameView();
    this.distance = distance;
    Object.assign(this.controls, viewLimits(this.size, distance));
    this.controls.cursor.copy(this.center);
    if (!this.moved) { this.resetView(true); return; }
    this.camera.position.copy(kept.position); this.controls.target.copy(kept.target);
    this.settle();
  }
  private place(target: Vector3, azimuth: number, elevation: number, distance: number): void {
    const flat = Math.cos(elevation) * distance;
    this.camera.position.set(target.x + Math.sin(azimuth) * flat, target.y + Math.sin(elevation) * distance, target.z + Math.cos(azimuth) * flat);
    this.camera.lookAt(target);
    this.camera.updateMatrixWorld();
  }
  /** Apply the controls' limits now, dropping any motion still gliding. */
  private settle(): void {
    const damping = this.controls.enableDamping;
    this.controls.enableDamping = false;
    this.controls.update();
    this.controls.enableDamping = damping;
  }

  /** The owner has moved the view from the default. */
  isMoved(): boolean { return this.moved; }

  /** The view as it is now. */
  view(): StageView {
    const offset = this.camera.position.clone().sub(this.controls.target);
    const spherical = new Spherical().setFromVector3(offset);
    const t = this.controls.target;
    return { distance: spherical.radius, azimuth: MathUtils.euclideanModulo(spherical.theta, Math.PI * 2), elevation: Math.PI / 2 - spherical.phi, target: [t.x, t.y, t.z] };
  }
  private tellView(): void { try { this.onView?.(this.view()); } catch { /* a listener never breaks the drawing */ } }

  private currentSpherical(): [number, number, number] {
    const offset = this.scratchVec.copy(this.camera.position).sub(this.controls.target);
    const spherical = new Spherical().setFromVector3(offset);
    return [spherical.radius, spherical.theta, spherical.phi];
  }
  private startCameraGlide(toTarget: Vec3, to: [number, number, number], duration: number): void {
    this.settle();
    const from = this.currentSpherical();
    const t = this.controls.target;
    this.cameraGlide = {
      fromTarget: [t.x, t.y, t.z], toTarget, from,
      to: [to[0], from[1] + shortestAngle(from[1], to[1]), to[2]],
      start: this.now(), duration,
    };
    this.invalidate();
  }
  private stepCameraGlide(now: number): boolean {
    const g = this.cameraGlide;
    if (!g) return false;
    const u = Math.min(1, Math.max(0, (now - g.start) / g.duration));
    const e = 1 - (1 - u) ** 3;
    const tx = g.fromTarget[0] + (g.toTarget[0] - g.fromTarget[0]) * e;
    const ty = g.fromTarget[1] + (g.toTarget[1] - g.fromTarget[1]) * e;
    const tz = g.fromTarget[2] + (g.toTarget[2] - g.fromTarget[2]) * e;
    const r = g.from[0] + (g.to[0] - g.from[0]) * e;
    const theta = g.from[1] + (g.to[1] - g.from[1]) * e;
    const phi = g.from[2] + (g.to[2] - g.from[2]) * e;
    this.controls.target.set(tx, ty, tz);
    this.camera.position.copy(this.controls.target).add(this.scratchVec.setFromSphericalCoords(r, phi, theta));
    this.camera.lookAt(this.controls.target);
    if (u >= 1) { this.cameraGlide = null; this.settle(); }
    this.tellView();
    return this.cameraGlide !== null;
  }

  /** Orbit by `azimuth` radians round the room and `elevation` up (the keyboard's way), within the limits. */
  turn(azimuth: number, elevation = 0): void {
    const base = this.cameraGlide ? this.cameraGlide.to : this.currentSpherical();
    const nextTheta = base[1] + azimuth;
    const nextPhi = MathUtils.clamp(base[2] - elevation, this.controls.minPolarAngle, this.controls.maxPolarAngle);
    this.moved = true;
    if (this.reducedMotion) {
      this.cameraGlide = null;
      this.camera.position.copy(this.controls.target).add(this.scratchVec.setFromSphericalCoords(base[0], nextPhi, nextTheta));
      this.settle();
      this.invalidate();
      return;
    }
    const target: Vec3 = this.cameraGlide ? [...this.cameraGlide.toTarget] : [this.controls.target.x, this.controls.target.y, this.controls.target.z];
    this.startCameraGlide(target, [base[0], nextTheta, nextPhi], STEP_GLIDE_S);
  }
  /** Zoom by `factor` (below 1 closer), within the limits. */
  zoom(factor: number): void {
    const base = this.cameraGlide ? this.cameraGlide.to : this.currentSpherical();
    const nextR = MathUtils.clamp(base[0] * factor, this.controls.minDistance || 0.1, this.controls.maxDistance || Infinity);
    this.moved = true;
    if (this.reducedMotion) {
      this.cameraGlide = null;
      this.camera.position.copy(this.controls.target).add(this.scratchVec.setFromSphericalCoords(nextR, base[2], base[1]));
      this.settle();
      this.invalidate();
      return;
    }
    const target: Vec3 = this.cameraGlide ? [...this.cameraGlide.toTarget] : [this.controls.target.x, this.controls.target.y, this.controls.target.z];
    this.startCameraGlide(target, [nextR, base[1], base[2]], STEP_GLIDE_S);
  }
  /** Back to the default view (eased when triggered by the owner, immediate on layout fit or reduced motion). */
  resetView(immediate = false): void {
    this.moved = false;
    if (immediate || this.reducedMotion) {
      this.cameraGlide = null;
      this.settle();
      this.controls.target.copy(this.center);
      this.place(this.center, AZIMUTH_DEFAULT, this.elevation, this.distance);
      this.settle();
      this.invalidate();
      this.tellView();
      return;
    }
    this.startCameraGlide([this.center.x, this.center.y, this.center.z], [this.distance, AZIMUTH_DEFAULT, Math.PI / 2 - this.elevation], RESET_GLIDE_S);
    this.tellView();
  }

  /** Something changed: draw again (and keep drawing while anything moves). */
  invalidate(): void {
    if (this.frame || this.paused || this.disposed) return;
    this.frame = requestAnimationFrame((time) => this.tick(time));
  }
  private drawnAt = -1;
  private tick(time: number): void {
    this.frame = 0;
    if (this.paused || this.disposed) return;
    const now = time / 1000;
    // Ambient motion (a bob, a breath) is drawn at 30 fps; walking, appearing and turning the view at full rate.
    const ambient = !this.fast && !this.cameraGlide && now >= this.fastUntil;
    const cap = ambient ? Math.min(30, this.maxFps / 2) : this.maxFps;
    if (frameTooSoon(now, this.lastTime, this.drawnAt, cap, this.maxFps)) { this.invalidate(); return; }
    this.drawnAt = now;
    const sinceLast = this.lastTime ? (now - this.lastTime) * 1000 : 0;
    const dt = this.lastTime ? Math.min(0.1, Math.max(0, now - this.lastTime)) : 1 / 60;
    this.lastTime = now;
    const perfNow = this.now();
    let busy = this.stepRoom(dt, now);
    let moving = false;
    for (const character of [...this.characters.values()]) {
      if (this.stepCharacter(character, perfNow, dt)) moving = true;
      if (character.body) for (const part of character.body.parts) if (stepPart(part, dt, now, this.reducedMotion)) busy = true;
    }
    const cameraMoving = this.stepCameraGlide(perfNow);
    this.fast = moving || cameraMoving;
    if (this.drawWindows(now)) busy = true;
    this.placeGlowLights();
    const gliding = this.glideAfterRelease(dt);
    this.renderer.render(this.scene, this.camera);
    this.onFrame?.(performance.now() - perfNow * 1000, sinceLast);
    if (gliding) this.fastUntil = now + 0.1;
    if (busy || moving || cameraMoving || gliding) this.invalidate(); else this.lastTime = 0;
  }
  /** Steps the room's own parts; whether any still moves. */
  private stepRoom(dt: number, now: number): boolean {
    let busy = false;
    if (this.built) for (const part of this.built.parts) if (stepPart(part, dt, now, this.reducedMotion)) busy = true;
    return busy;
  }
  /**
   * Glides the view on to a stop after the owner lets go (damping); whether it still glides. The controls take a
   * fixed share of the motion per update; scaled to this frame's length, the glide lasts as long at 120 Hz as at 60.
   * Only this update: the controls' own updates on each pointer move keep the base share, so a drag answers the hand
   * the same at any refresh rate.
   */
  private glideAfterRelease(dt: number): boolean {
    this.controls.dampingFactor = 1 - (1 - DAMPING_PER_60HZ_FRAME) ** (dt * 60);
    const gliding = !this.cameraGlide && this.controls.enableDamping && this.controls.update();
    this.controls.dampingFactor = DAMPING_PER_60HZ_FRAME;
    return gliding;
  }

  pause(): void {
    this.paused = true; if (this.frame) cancelAnimationFrame(this.frame); this.frame = 0; this.lastTime = 0;
    // Wandering stands still while the page is hidden (placeCharacters holds it too).
    if (this.wanderTimer) clearTimeout(this.wanderTimer);
    this.wanderTimer = null;
  }
  resume(): void { if (!this.paused) return; this.paused = false; this.wanderNow(); this.invalidate(); }

  /**
   * A picture of the room as it is now, as base64 PNG no larger than
   * `maxBytes` decoded: rendered, copied in the same task (the drawing
   * buffer is not kept), then scaled down until it fits.
   */
  capture(maxBytes: number, longest = 1600): string | null {
    if (!this.home || this.disposed) return null;
    // A clear canvas would make a picture with no backdrop at all: draw this one on the light theme's dusk.
    const clear = this.scene.background === null;
    if (clear) this.scene.background = new Color(CAPTURE_BACKDROP_LIGHT);
    this.renderer.render(this.scene, this.camera);
    // The page's canvas is drawn clear again on the next frame.
    if (clear) { this.scene.background = null; this.invalidate(); }
    const source = this.renderer.domElement;
    const copy = document.createElement("canvas");
    copy.width = source.width; copy.height = source.height;
    const context = copy.getContext("2d");
    if (!context || !copy.width || !copy.height) return null;
    context.drawImage(source, 0, 0);
    let scale = Math.min(1, longest / Math.max(copy.width, copy.height));
    for (let attempt = 0; attempt < 8; attempt++) {
      const out = document.createElement("canvas");
      out.width = Math.max(1, Math.round(copy.width * scale)); out.height = Math.max(1, Math.round(copy.height * scale));
      out.getContext("2d")?.drawImage(copy, 0, 0, out.width, out.height);
      const url = out.toDataURL("image/png");
      const base64 = url.slice(url.indexOf(",") + 1);
      if (base64Bytes(base64) <= maxBytes) return base64;
      scale *= 0.7;
    }
    return null;
  }

  private clearWorld(): void {
    if (this.world) this.scene.remove(this.world);
    this.characters.clear();
    this.seats = new Map();
    if (this.wanderTimer) clearTimeout(this.wanderTimer);
    this.wanderTimer = null;
    this.resources?.dispose();
    this.resources = null; this.world = null; this.built = null;
  }

  dispose(): void {
    this.disposed = true;
    if (this.frame) cancelAnimationFrame(this.frame);
    this.controls.dispose();
    this.clearWorld();
    this.sun.shadow.map?.dispose();
    this.sun.dispose(); this.hemi.dispose(); for (const light of this.glowLights) light.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}
