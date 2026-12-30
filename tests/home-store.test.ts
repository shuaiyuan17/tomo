import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureStarterScene, HomeSceneStore } from "../src/home/store.js";
import { STARTER_SCENE } from "../src/home/starter.js";
import { MAX_SCENE_BYTES, type HomeScene } from "../src/home/scene.js";

/**
 * `denied`: folders whose entries' lstat fails with EACCES, as a folder that
 * cannot be looked into does for any user but root (the scene's open checks
 * with lstat too, so it reads as unreadable). `unlistable`: folders whose
 * listing fails with EACCES.
 */
const { denied, unlistable } = vi.hoisted(() => ({ denied: new Set<string>(), unlistable: new Set<string>() }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const eacces = (call: string, path: unknown) => Object.assign(new Error(`EACCES: permission denied, ${call} '${String(path)}'`), { code: "EACCES" });
  const lstatSync = ((path: string, ...rest: unknown[]) => {
    if ([...denied].some((dir) => String(path).startsWith(`${dir}/`))) throw eacces("lstat", path);
    return (real.lstatSync as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof real.lstatSync;
  const readdirSync = ((path: string, ...rest: unknown[]) => {
    if (unlistable.has(String(path))) throw eacces("scandir", path);
    return (real.readdirSync as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof real.readdirSync;
  return { ...real, lstatSync, readdirSync };
});

let root: string, workspace: string, home: string, lastGood: string;
const stores: HomeSceneStore[] = [];
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

function mine(name = "Mine"): HomeScene {
  return { version: 1, name, room: { size: [5, 3, 5], floor: "#333333", walls: "#eeeeee" }, objects: [{ id: "cube", shape: "box", at: [0, 0, 0] }] };
}
function store(): HomeSceneStore {
  const s = new HomeSceneStore({ workspaceDir: workspace, lastGoodPath: lastGood, debounceMs: 20, pollMs: 100 });
  stores.push(s);
  return s;
}
const write = (scene: unknown) => writeFileSync(join(home, "scene.json"), typeof scene === "string" ? scene : JSON.stringify(scene));

beforeEach(() => {
  // Real path: the home reads through realpath, and the stubs above match by prefix.
  root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-home-store-")));
  workspace = join(root, "workspace");
  home = join(workspace, "home");
  lastGood = join(root, "data", "home", "last-good.json");
  mkdirSync(join(workspace, "memory", "private"), { recursive: true });
});
afterEach(() => { for (const s of stores.splice(0)) s.stop(); denied.clear(); unlistable.clear(); vi.useRealTimers(); rmSync(root, { recursive: true, force: true }); });

describe("home scene store", () => {
  it("creates the starter file on first use, and never overwrites one", () => {
    expect(ensureStarterScene(workspace)).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "scene.json"), "utf8"))).toEqual(STARTER_SCENE);
    expect(existsSync(join(home, "assets"))).toBe(true);
    write(mine());
    expect(ensureStarterScene(workspace)).toBe(false);
    expect(JSON.parse(readFileSync(join(home, "scene.json"), "utf8")).name).toBe("Mine");
  });

  it("does not create the starter through a symlinked home", () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, home);
    expect(ensureStarterScene(workspace)).toBe(false);
    expect(existsSync(join(elsewhere, "scene.json"))).toBe(false);
  });

  it("serves the starter file as the starter, then Tomo's scene once it is good", () => {
    const s = store();
    s.start();
    expect(s.view()).toMatchObject({ starter: true, scene: STARTER_SCENE });
    expect(s.view().problems).toBeUndefined();
    write(mine());
    const view = s.refresh();
    expect(view).toMatchObject({ starter: false, scene: mine() });
    expect(JSON.parse(readFileSync(lastGood, "utf8"))).toEqual(mine());
  });

  it("a broken write keeps the last good scene, with the problems; a restart still shows it", () => {
    const s = store();
    s.start();
    write(mine());
    const good = s.refresh();
    write("{ not json");
    const broken = s.refresh();
    expect(broken.scene).toEqual(mine());
    expect(broken.problems?.[0]).toMatch(/not valid JSON/);
    expect(broken.revision).not.toBe(good.revision);
    write({ ...mine(), objects: [{ kind: "nope" }] });
    expect(s.refresh().problems?.[0]).toContain('kind "nope" is not defined');
    s.stop();
    const again = store();
    again.start();
    expect(again.view().scene).toEqual(mine());
    expect(again.view().starter).toBe(false);
    expect(again.view().problems?.length).toBe(1);
  });

  it("with no good scene ever, a broken file shows the starter and says why", () => {
    mkdirSync(home);
    write("[]");
    const s = store();
    s.start();
    expect(s.view().scene).toEqual(STARTER_SCENE);
    expect(s.view().starter).toBe(true);
    expect(s.view().problems?.length).toBeGreaterThan(0);
  });

  it("an unreadable last-good file is ignored, not trusted", () => {
    mkdirSync(join(root, "data", "home"), { recursive: true });
    writeFileSync(lastGood, JSON.stringify({ version: 1, objects: [], script: "x" }));
    mkdirSync(home);
    write("broken");
    const s = store();
    s.start();
    expect(s.view().scene).toEqual(STARTER_SCENE);
  });

  it("refuses a symlinked or hard-linked scene file and an oversized one", () => {
    const s = store();
    s.start();
    write(mine());
    s.refresh();
    const outside = join(workspace, "memory", "private", "secret.json");
    writeFileSync(outside, JSON.stringify(mine("secret")));
    rmSync(join(home, "scene.json"));
    symlinkSync(outside, join(home, "scene.json"));
    expect(s.refresh().problems?.[0]).toContain("is a link");
    expect(s.view().scene.name).toBe("Mine");
    rmSync(join(home, "scene.json"));
    linkSync(outside, join(home, "scene.json"));
    expect(s.refresh().problems?.[0]).toContain("is a link");
    rmSync(join(home, "scene.json"));
    write(" ".repeat(MAX_SCENE_BYTES + 10));
    expect(s.refresh().problems?.[0]).toContain("larger than 256 KiB");
    expect(JSON.stringify(s.view())).not.toContain("secret");
  });

  it("a symlinked home folder reads as missing", () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "scene.json"), JSON.stringify(mine("elsewhere")));
    symlinkSync(elsewhere, home);
    const s = store();
    s.start();
    expect(s.view().scene).toEqual(STARTER_SCENE);
    expect(s.view().problems?.[0]).toContain("does not exist");
  });

  /** One poll (100 ms in these tests) and the debounce after it (20 ms). */
  const settle = () => vi.advanceTimersByTime(100 + 20);

  it("survives the folder being deleted and replaced, and notices without being asked", () => {
    vi.useFakeTimers();
    const s = store();
    const heard = vi.fn();
    s.onChange(heard);
    s.start();
    write(mine());
    settle();
    expect(s.view().scene.name).toBe("Mine");
    rmSync(home, { recursive: true });
    settle();
    expect(s.view().problems?.[0]).toContain("does not exist");
    expect(s.view().scene.name).toBe("Mine");
    const fresh = join(workspace, "home-new");
    mkdirSync(fresh);
    writeFileSync(join(fresh, "scene.json"), JSON.stringify(mine("Replaced")));
    renameSync(fresh, home);
    settle();
    expect(s.view().scene.name).toBe("Replaced");
    expect(s.view().problems).toBeUndefined();
    expect(heard).toHaveBeenCalled();
  });

  it("notices a scene replaced by rename, and pictures added, changed and removed", () => {
    vi.useFakeTimers();
    const s = store();
    s.start();
    const tmp = join(home, "scene.json.tmp");
    writeFileSync(tmp, JSON.stringify({ ...mine("Atomic"), objects: [{ picture: "art.png", at: [0, 1, -2.4], size: [1, 1, 0.02] }] }));
    renameSync(tmp, join(home, "scene.json"));
    settle();
    // A picture that is not there costs only its panel: the scene is served, with a warning, and lists no picture.
    expect(s.view().scene.name).toBe("Atomic");
    expect(s.view().problems).toBeUndefined();
    expect(s.view().warnings?.[0]).toContain('picture "art.png" is not in home/assets/');
    expect(s.view().pictures).toEqual({});
    writeFileSync(join(home, "assets", "art.png"), PNG);
    settle();
    expect(s.view()).toMatchObject({ scene: { name: "Atomic" }, pictures: { "art.png": expect.stringMatching(/^[a-f0-9]{16}$/) } });
    expect(s.view().problems).toBeUndefined();
    expect(s.view().warnings).toBeUndefined();
    const before = s.view().revision;
    writeFileSync(join(home, "assets", "art.png"), Buffer.concat([PNG, Buffer.from([0])]));
    settle();
    expect(s.view().revision).not.toBe(before);
    rmSync(join(home, "assets", "art.png"));
    settle();
    expect(s.view().warnings?.[0]).toContain('picture "art.png" is not in home/assets/');
    expect(s.view().problems).toBeUndefined();
    expect(s.view().scene.name).toBe("Atomic");
  });

  it("changes arriving together are read once, after the debounce", () => {
    vi.useFakeTimers();
    const s = store();
    const heard = vi.fn();
    s.start();
    s.onChange(heard);
    write(mine("One"));
    vi.advanceTimersByTime(100);
    write(mine("Two"));
    vi.advanceTimersByTime(19);
    expect(heard).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(s.view().scene.name).toBe("Two");
  });

  it("hears nothing after stop", () => {
    vi.useFakeTimers();
    const s = store();
    const heard = vi.fn();
    s.start();
    s.onChange(heard);
    write(mine());
    vi.advanceTimersByTime(100);
    s.stop();
    settle();
    vi.advanceTimersByTime(10_000);
    expect(heard).not.toHaveBeenCalled();
    expect(s.view().starter).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  /** What is on disk: the scene file and the last good copy, which an unreadable folder must not change. */
  const onDisk = () => [readFileSync(join(home, "scene.json"), "utf8"), readFileSync(lastGood, "utf8")];

  it("a home folder it cannot look into is not a deleted one: one problem, cleared when it can again", () => {
    vi.useFakeTimers();
    const s = store();
    s.start();
    write(mine());
    settle();
    const shown = s.view();
    const files = onDisk();
    const heard = vi.fn();
    s.onChange(heard);
    denied.add(home);
    try {
      settle();
      expect(s.view().scene).toEqual(mine());
      expect(s.view().problems).toEqual([expect.stringContaining("could not be read")]);
      // Staying unreadable is no change: nothing more is read or heard.
      vi.advanceTimersByTime(5_000);
      expect(heard).toHaveBeenCalledTimes(1);
    } finally { denied.clear(); }
    settle();
    expect(s.view().scene).toEqual(mine());
    expect(s.view().problems).toBeUndefined();
    expect(s.view().revision).toBe(shown.revision);
    expect(heard).toHaveBeenCalledTimes(2);
    expect(onDisk()).toEqual(files);
    write(mine("Later"));
    settle();
    expect(s.view().scene.name).toBe("Later");
  });

  it("a read asked for while the folder cannot be looked into does not leave its problem behind", () => {
    vi.useFakeTimers();
    const s = store();
    s.start();
    write(mine());
    settle();
    const files = onDisk();
    denied.add(home);
    // A home_check reads at once, before any poll; the poll then sees the outage too.
    expect(s.refresh().problems).toEqual([expect.stringContaining("could not be read")]);
    settle();
    expect(s.view().scene).toEqual(mine());
    // Back, with every stamp as it was (an I/O error that passed, a network filesystem returning).
    denied.clear();
    settle();
    expect(s.view().problems).toBeUndefined();
    expect(s.view().scene).toEqual(mine());
    expect(onDisk()).toEqual(files);
  });

  it("an assets folder that cannot be listed is one change in, one out, and the last good scene stays", () => {
    vi.useFakeTimers();
    const s = store();
    s.start();
    writeFileSync(join(home, "assets", "art.png"), PNG);
    write({ ...mine("Pictured"), objects: [{ picture: "art.png", at: [0, 1, -2.4], size: [1, 1, 0.02] }] });
    settle();
    expect(s.view().problems).toBeUndefined();
    const shown = s.view();
    const files = onDisk();
    const heard = vi.fn();
    s.onChange(heard);
    unlistable.add(join(home, "assets"));
    try {
      settle();
      expect(s.view().scene).toEqual(shown.scene);
      expect(s.view().problems?.length).toBe(1);
      vi.advanceTimersByTime(5_000);
      expect(heard).toHaveBeenCalledTimes(1);
    } finally { unlistable.clear(); }
    settle();
    expect(s.view().problems).toBeUndefined();
    expect(s.view().revision).toBe(shown.revision);
    expect(heard).toHaveBeenCalledTimes(2);
    expect(onDisk()).toEqual(files);
  });

  it("a write landing during the first read is seen", () => {
    vi.useFakeTimers();
    mkdirSync(join(home, "assets"), { recursive: true });
    write(mine("First"));
    const s = store();
    // The first read changes the view (nothing good was kept before), so this runs right after it.
    let once = false;
    s.onChange(() => { if (!once) { once = true; write(mine("Second")); } });
    s.start();
    expect(once).toBe(true);
    expect(s.view().scene.name).toBe("First");
    settle();
    expect(s.view().scene.name).toBe("Second");
  });

  it("does not crash or spin without a workspace at all", () => {
    rmSync(workspace, { recursive: true });
    const s = store();
    s.start();
    expect(s.view().scene).toEqual(STARTER_SCENE);
    expect(s.refresh().problems?.[0]).toContain("does not exist");
  });

  it("the revision covers the asset files; pictures must be usable", () => {
    const s = store();
    s.start();
    write({ ...mine(), objects: [{ picture: "art.png", at: [0, 1, -2.4], size: [1, 1, 0.02] }] });
    expect(s.refresh().warnings?.[0]).toContain('picture "art.png" is not in home/assets/');
    writeFileSync(join(home, "assets", "art.png"), "not a png at all");
    const refused = s.refresh();
    expect(refused.warnings?.[0]).toContain("cannot be used: its content is not the kind of image");
    expect([refused.problems, refused.pictures, refused.scene.name]).toEqual([undefined, {}, "Mine"]);
    writeFileSync(join(home, "assets", "art.png"), PNG);
    const first = s.refresh();
    expect(first.problems).toBeUndefined();
    expect(first.warnings).toBeUndefined();
    expect(Object.keys(first.pictures!)).toEqual(["art.png"]);
    writeFileSync(join(home, "assets", "other.png"), PNG);
    expect(s.refresh().revision).not.toBe(first.revision);
  });
});
