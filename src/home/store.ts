import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathStamp, pollForChanges } from "../fs-poll.js";
import { writeFileAtomicSync } from "../fs-utils.js";
import { log } from "../logger.js";
import { checkHomeScene, checkHomeSceneText, drawnModels, namedPictures, type HomeCheckResult } from "./check.js";
import type { HomeModelMeta, ServedModel } from "./model.js";
import { ASSETS_DIR, describeHomeReadError, HOME_DIR, homeDirectory, listHomeAssets, MAX_ASSET_ENTRIES, noHomeAssets, readHomeJson, SCENE_FILE, type HomeAssets } from "./files.js";
import { MAX_SCENE_BYTES, type HomeScene } from "./scene.js";
import { STARTER_SCENE } from "./starter.js";

/**
 * Always a valid scene: the file checked whole, else the last good one
 * (persisted, so a restart with a broken file still shows a room), else the
 * starter. Changes are seen by a stat poll (`fs-poll.ts`: no fs.watch, whose
 * close blocks the thread on macOS), then read after a short debounce; the
 * poll never throws or spins.
 */

export interface HomeView {
  scene: HomeScene;
  /** Changes whenever the served scene, its problems or an asset file does. */
  revision: string;
  /** The models the served scene draws, by file name, numbers only; absent when it draws none. A model it names that is not here is left out. */
  models?: Record<string, ServedModel>;
  /**
   * The pictures the served scene hangs that can be used, by file name, each
   * with a token that changes when its file does; absent when the scene names
   * no picture. A picture it names that is not here has an empty panel.
   */
  pictures?: Record<string, string>;
  /** The served scene is the starter room (the built-in fallback, or a file still identical to it). */
  starter: boolean;
  /** Why the file on disk is not what is shown; absent when it is. */
  problems?: string[];
  warnings?: string[];
}

export interface HomeSceneStoreOptions {
  workspaceDir: string;
  /** Where the last good scene is kept across restarts. */
  lastGoodPath: string;
  debounceMs?: number;
  pollMs?: number;
}

const HOME_DEBOUNCE_MS = 200;
const HOME_POLL_MS = 1_000;

export class HomeSceneStore {
  private current: HomeView;
  private lastGood: HomeScene | undefined;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private stopPoll: (() => void) | undefined;
  private listeners = new Set<(view: HomeView) => void>();
  private readonly debounceMs: number;
  private readonly pollMs: number;

  constructor(private readonly options: HomeSceneStoreOptions) {
    this.debounceMs = options.debounceMs ?? HOME_DEBOUNCE_MS;
    this.pollMs = options.pollMs ?? HOME_POLL_MS;
    this.lastGood = this.loadLastGood();
    this.current = this.compose(this.lastGood ?? STARTER_SCENE, [], [], noHomeAssets(), this.lastGood === undefined);
  }

  /** Creates the starter file if there is none, loads, and starts watching. */
  start(): void {
    ensureStarterScene(this.options.workspaceDir);
    // The poll's baseline first: a write landing during the first read is then a change.
    this.stopPoll = pollForChanges({ intervalMs: this.pollMs, signature: () => this.statSignature(), onChange: () => this.schedule() });
    this.refresh();
  }
  stop(): void {
    this.stopPoll?.();
    this.stopPoll = undefined;
    clearTimeout(this.debounce);
    this.debounce = undefined;
  }
  onChange(fn: (view: HomeView) => void): () => void { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  view(): HomeView { return this.current; }

  /** Re-reads now (synchronously) and returns the view; listeners hear of a new revision. */
  refresh(): HomeView {
    let next: HomeView;
    try {
      const assets = listHomeAssets(this.options.workspaceDir);
      const result = this.readAndCheck(assets);
      if (result.ok && result.scene) {
        if (!this.lastGood || !isDeepStrictEqual(this.lastGood, result.scene)) {
          this.lastGood = result.scene;
          this.saveLastGood(result.scene);
        }
        next = this.compose(result.scene, [], result.warnings, assets, false);
      } else {
        next = this.compose(this.lastGood ?? STARTER_SCENE, result.problems, result.warnings, assets, this.lastGood === undefined);
      }
    } catch (error) {
      log.warn({ err: error }, "Home scene could not be refreshed; keeping the current one");
      return this.current;
    }
    const changed = next.revision !== this.current.revision;
    this.current = next;
    if (changed) for (const fn of this.listeners) try { fn(next); } catch { /* a listener never breaks the store */ }
    return next;
  }

  /** The live file, checked against the given assets. */
  private readAndCheck(assets: HomeAssets): HomeCheckResult {
    const read = readHomeJson(this.options.workspaceDir, SCENE_FILE);
    if (!read.ok) return { ok: false, problems: [describeHomeReadError(SCENE_FILE, read.error)], warnings: [] };
    return checkHomeSceneText(read.text, checkOptionsFor(assets));
  }

  private compose(scene: HomeScene, problems: string[], warnings: string[], assets: HomeAssets, fallback: boolean): HomeView {
    const hash = createHash("sha256").update(JSON.stringify(scene)).update("\0").update(JSON.stringify(problems));
    for (const asset of [...assets.usable, ...assets.models]) hash.update(`\0${asset.name}:${asset.size}:${asset.mtimeMs}:${asset.ino}`);
    // Whatever scene is served (the file's, the last good one, the starter), its models are judged against the files there are now.
    const version = (file: { size: number; mtimeMs: number; ino: number }): string => createHash("sha256").update(`${file.size}:${file.mtimeMs}:${file.ino}`).digest("hex").slice(0, 16);
    const versions = new Map(assets.models.map((file) => [file.name, version(file)]));
    const named = namedPictures(scene);
    const pictures = Object.fromEntries(assets.usable.filter((file) => named.has(file.name)).map((file) => [file.name, version(file)]));
    const drawn = drawnModels(scene, new Map(assets.models.map((file) => [file.name, file.model]))).drawn;
    const models = Object.fromEntries([...drawn].map(([name, model]): [string, ServedModel] => [name, { ...model, version: versions.get(name) ?? "" }]));
    return {
      scene, revision: hash.digest("hex").slice(0, 32), ...(Object.keys(models).length ? { models } : {}), ...(named.size ? { pictures } : {}),
      starter: fallback || isDeepStrictEqual(scene, STARTER_SCENE),
      ...(problems.length ? { problems } : {}), ...(warnings.length ? { warnings } : {}),
    };
  }

  private loadLastGood(): HomeScene | undefined {
    try {
      const fd = openSync(this.options.lastGoodPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (!fstatSync(fd).isFile() || fstatSync(fd).size > MAX_SCENE_BYTES * 2) return undefined;
        const text = readFileSync(fd, "utf8");
        // Re-checked like any scene (no asset check: pictures are checked against the folder when served).
        const result = checkHomeScene(JSON.parse(text));
        return result.ok ? result.scene : undefined;
      } finally { closeSync(fd); }
    } catch { return undefined; }
  }
  private saveLastGood(scene: HomeScene): void {
    try {
      mkdirSync(dirname(this.options.lastGoodPath), { recursive: true });
      writeFileAtomicSync(this.options.lastGoodPath, `${JSON.stringify(scene)}\n`, { mode: 0o600 });
    } catch (error) { log.warn({ err: error }, "Could not save the last good home scene; it is kept in memory only"); }
  }

  /**
   * Cheap: lstat of `home`, the scene, `assets` and each entry in it (a folder
   * replaced by rename shows as a new inode). A path that cannot be looked at
   * or listed is recorded by its error code, not as missing: becoming
   * unreadable and readable again are each one change, which `refresh` reads
   * (last good scene plus a problem), and staying unreadable is no change.
   */
  private statSignature(): string {
    const stamp = (path: string): string => {
      try { return pathStamp(path); } catch (error) { return `!${errorCode(error)}`; }
    };
    const home = join(this.options.workspaceDir, HOME_DIR);
    const parts = [stamp(home), stamp(join(home, SCENE_FILE)), stamp(join(home, ASSETS_DIR))];
    const assets = homeDirectory(this.options.workspaceDir, ASSETS_DIR);
    if (assets) {
      try {
        for (const name of readdirSync(assets).sort().slice(0, MAX_ASSET_ENTRIES)) parts.push(`${name}=${stamp(join(assets, name))}`);
      } catch (error) { parts.push(`assets!${errorCode(error)}`); }
    }
    return parts.join("|");
  }
  private schedule(): void {
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      this.refresh();
    }, this.debounceMs);
    this.debounce.unref?.();
  }
}

/** What a check needs to know of the files in `home/assets/`. */
export function checkOptionsFor(assets: HomeAssets): { assets: Set<string>; refusedAssets: Map<string, string>; models: Map<string, HomeModelMeta>; refusedModels: Map<string, string>; assetsUnlistable?: boolean } {
  return { ...(assets.unlistable ? { assetsUnlistable: true } : {}), assets: new Set(assets.usable.map((a) => a.name)), refusedAssets: assets.refused,
    models: new Map(assets.models.map((file) => [file.name, file.model])), refusedModels: assets.refusedModels };
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? "unknown";
}

/** Never overwrites (O_EXCL), never follows or creates through a link. */
export function ensureStarterScene(workspaceDir: string): boolean {
  try {
    const home = join(workspaceDir, HOME_DIR);
    try {
      const stat = lstatSync(home);
      if (!stat.isDirectory()) return false;
    } catch {
      mkdirSync(home, { mode: 0o755 });
    }
    if (!homeDirectory(workspaceDir)) return false;
    try { if (!lstatSync(join(home, ASSETS_DIR)).isDirectory()) { /* something else is there: leave it */ } }
    catch { mkdirSync(join(home, ASSETS_DIR)); }
    const fd = openSync(join(home, SCENE_FILE), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    try { writeSync(fd, `${JSON.stringify(STARTER_SCENE, null, 2)}\n`); } finally { closeSync(fd); }
    return true;
  } catch { return false; }
}
