import { useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { cn } from "@/lib/utils";
import type { HomeScene } from "../../../src/home/scene.js";
import type { HomeStatus } from "../../../src/home/status.js";
import { stageSignature, stageState } from "./stage-state.js";
import { HomeStage } from "./three/stage.js";
import type { SceneModels } from "./layout.js";
import type { LoadedModel } from "./three/resources.js";
import { chunk } from "../chunk.js";
import { ModelCache } from "./model-cache.js";
import { loadPicture } from "./picture-source.js";
import { VersionedCache } from "./versioned-cache.js";
import { i18n, useTranslation } from "../i18n/index.js";

/**
 * The room itself: the only module that loads three.js, in its own chunk
 * (home-page.tsx imports it on demand). It owns one HomeStage for as long as
 * it is mounted and hands it the evaluated state.
 */

/**
 * The model reader, its own chunk: fetched the first time a scene draws a
 * model, never for a room without one (tests/web-home-models.test.ts).
 */
const loadModels = chunk(() => import("./three/models.js"));
/** A model's file, read like any API read (the header, the cookie), then parsed as data. A failure costs that model only. */
async function fetchModel(name: string, version: string): Promise<LoadedModel> {
  const response = await fetch(`/api/v1/home/models/${encodeURIComponent(name)}?v=${encodeURIComponent(version)}`, { headers: { "x-tomo-request": "1" } });
  if (!response.ok) throw new Error("no model");
  const bytes = await response.arrayBuffer();
  return (await loadModels()).parseModel(bytes);
}

export interface RoomHandle { capture(maxBytes: number): string | null }
export type RoomFailure = "webgl" | "lost";

const TURN_PER_KEY = 0.12;
const ZOOM_PER_KEY = 1.15;

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    const list = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(list.matches);
    list.addEventListener("change", update);
    return () => list.removeEventListener("change", update);
  }, []);
  return reduced;
}

export function RoomView({ scene, revision, models, pictures, status, now, label, handle, onFailure, onReady, backdrop = "scene" }: {
  scene: HomeScene; revision: string; models?: SceneModels;
  /** The pictures that can be used, each with its version (WebHome.pictures); one the scene names that is not here keeps an empty panel. Absent: the scene names none (or the server says nothing of them, and each is asked for by its address). */
  pictures?: Readonly<Record<string, string>>; status: HomeStatus; now: number; label: string;
  /** "clear": the canvas stays clear so the page's own (light theme) backdrop shows; "scene": the scene's backdrop. */
  backdrop?: "scene" | "clear";
  handle: MutableRefObject<RoomHandle | null>; onFailure: (failure: RoomFailure) => void; onReady?: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const stage = useRef<HomeStage | null>(null);
  const modelCache = useRef<ModelCache | null>(null);
  const pictureCache = useRef<VersionedCache<HTMLCanvasElement> | null>(null);
  const [ready, setReady] = useState(false);
  /** The owner moved the view away from the default: a reset button shows. */
  const [moved, setMoved] = useState(false);
  const reduced = usePrefersReducedMotion();
  const failure = useRef(onFailure);
  failure.current = onFailure;

  useEffect(() => {
    if (!canvas.current || !box.current) return;
    const kept = new ModelCache(fetchModel);
    modelCache.current = kept;
    // Each picture as the small canvas it is drawn from, by name and version: a room built again asks for no picture whose file did not change.
    // What is let go of gives its pixels back at once.
    const hung = new VersionedCache<HTMLCanvasElement>((name, version) => loadPicture(`/api/v1/home/assets/${encodeURIComponent(name)}?r=${encodeURIComponent(version)}`),
      (canvas) => { canvas.width = 0; canvas.height = 0; });
    pictureCache.current = hung;
    let made: HomeStage;
    try { made = new HomeStage(canvas.current, (name, revision) => `/api/v1/home/assets/${encodeURIComponent(name)}?r=${encodeURIComponent(revision)}`, (name, version) => kept.get(name, version), (name, version) => hung.get(name, version)); }
    catch { failure.current("webgl"); return; }
    stage.current = made;
    // The view, rounded, on the element: for tests and anything that reads the DOM.
    let lastView = "";
    made.onView = (view) => {
      const next = JSON.stringify({ ...view, target: view.target.map((v) => Math.round(v * 100) / 100), distance: Math.round(view.distance * 1000) / 1000,
        azimuth: Math.round(view.azimuth * 1000) / 1000, elevation: Math.round(view.elevation * 1000) / 1000 });
      if (next !== lastView) { lastView = next; box.current?.setAttribute("data-view", next); }
      setMoved(made.isMoved());
    };
    handle.current = { capture: (maxBytes) => made.capture(maxBytes) };
    const element = box.current, surface = canvas.current;
    const observer = new ResizeObserver(() => made.resize(element.clientWidth, element.clientHeight));
    observer.observe(element);
    made.resize(element.clientWidth, element.clientHeight);
    const visibility = () => { if (document.hidden) made.pause(); else made.resume(); };
    document.addEventListener("visibilitychange", visibility);
    visibility();
    const lost = (event: Event) => { event.preventDefault(); failure.current("lost"); };
    surface.addEventListener("webglcontextlost", lost);
    setReady(true);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", visibility);
      surface.removeEventListener("webglcontextlost", lost);
      handle.current = null; stage.current = null;
      made.dispose();
      kept.clear();
      hung.clear();
      setReady(false);
    };
  }, [handle]);

  useEffect(() => { if (stage.current) stage.current.reducedMotion = reduced; stage.current?.invalidate(); }, [reduced, ready]);
  useEffect(() => { stage.current?.setBackdrop(backdrop); }, [backdrop, ready]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a new onReady from the parent is no reason to rebuild the scene
  useEffect(() => { if (ready) { modelCache.current?.keepOnly(new Set(Object.keys(models ?? {}))); pictureCache.current?.keepOnly(new Set(Object.keys(pictures ?? {}))); stage.current?.setScene(scene, revision, models, pictures); onReady?.(); } }, [scene, revision, ready]);

  // The sign values are words (an idle span, the caption): worked out again when the language changes.
  const { i18n: language } = useTranslation();
  const state = useMemo(() => stageState(status, now),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- language.language: signValues reads the current language through i18n
    [status, now, language.language]);
  const signature = stageSignature(state);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `signature` stands in for `state`, which is new every tick
  useEffect(() => { if (ready) stage.current?.setState(state); }, [signature, ready, scene, revision]);

  // The stage's gestures (OrbitControls), with touch-action: none keeping them
  // off the page's own scrolling; the keys and a double-click do the same.
  return <><div ref={box} data-testid="home-view" className="relative size-full min-h-0 touch-none select-none outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    role="img" aria-label={i18n.t("home:viewLabel", { label })} tabIndex={0} data-state={ready ? "ready" : "loading"}
    onKeyDown={(event) => {
      const key = event.key;
      if (key === "ArrowLeft" || key === "ArrowRight") stage.current?.turn(key === "ArrowLeft" ? TURN_PER_KEY : -TURN_PER_KEY);
      else if (key === "ArrowUp" || key === "ArrowDown") stage.current?.turn(0, key === "ArrowUp" ? TURN_PER_KEY : -TURN_PER_KEY);
      else if (key === "+" || key === "=" || key === "-") stage.current?.zoom(key === "-" ? ZOOM_PER_KEY : 1 / ZOOM_PER_KEY);
      else if (key === "Home") stage.current?.resetView();
      else return;
      event.preventDefault();
    }}
    onDoubleClick={() => stage.current?.resetView()}>
    <canvas ref={canvas} className={cn("block size-full cursor-grab touch-none transition-opacity duration-(--motion-move) active:cursor-grabbing", ready ? "opacity-100" : "opacity-0")} />
  </div>
  {moved ? <button type="button" data-press="control" onClick={() => stage.current?.resetView()} onDoubleClick={(event) => event.stopPropagation()}
      className="absolute right-3 bottom-2.5 rounded-full bg-background/75 px-2 py-0.5 text-micro text-muted-foreground transition-[color,scale] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">{i18n.t("home:resetView")}</button>
      : <span aria-hidden="true" className="pointer-events-none absolute right-3 bottom-2.5 rounded-full bg-background/75 px-2 py-0.5 text-micro text-muted-foreground">{i18n.t("home:dragHint")}</span>}
  </>;
}
