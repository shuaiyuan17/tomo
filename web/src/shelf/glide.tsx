import { Component, createRef, type ReactNode } from "react";
import { glideMs, glideSteps } from "../chat-glide.js";
import { EASE_SOFT, MOTION_MS, reducedMotion } from "../motion.js";

/**
 * How the Shelf's list moves (rules: web/AGENTS.md "The Shelf's list"). A change is laid out at once; what is on
 * screen then travels from where it was by `transform`, on the chat's own spring, and what opens or closes is
 * uncovered by `clip-path`. Only rows on screen are animated, however long the list is.
 *
 * What left is shown on its way out by a copy (`ghost`): inert, hidden from assistive technology, without the ids
 * and `data-*` the page finds rows by, so nothing takes it for a row.
 *
 * What takes part is marked: `data-glide` (a key, unique in the list) on rows, headings, folder tags and the two
 * ends of the list; `data-glide-card` too where it moves on its own in both directions (a grid's card, a tag). Rows
 * in two columns move as cards do.
 */

const STEPS = glideSteps({ x: 100, v: 0 });
/** Every move of one change shares this curve, so an edge and the rows behind it stay together. */
const SPRING = { duration: glideMs(STEPS), easing: `linear(${STEPS.map((x) => (1 - x / 100).toFixed(4)).join(", ")})` };
const SOFT = `cubic-bezier(${EASE_SOFT.join(", ")})`;
const FADE_IN = { duration: MOTION_MS.enter, easing: SOFT };
const FADE_OUT = { duration: MOTION_MS.quick, easing: SOFT };
/** How far a list travels as a folder opens or closes: this share of its width, at most PUSH_PX. */
const PUSH = 0.3, PUSH_PX = 160;
const TITLE_PX = 24;
const CARD_SCALE = 0.96;
/** A new card comes in once those that make room for it are mostly out of its place. */
const CARD_WAIT_MS = 100;

interface Box { key: string; node: HTMLElement; card: boolean; left: number; top: number; width: number; height: number }
interface Shot {
  signature: string;
  section: Box | null;
  /** Where the column's content starts: its padding is part of what moves. */
  start: number;
  /** What scrolls: only what is inside it is on screen. */
  view: Box | null;
  boxes: Map<string, Box>;
  title: Box | null;
  /** The title as it was: the element stays, and says another folder's name by the time it is needed. */
  titled: HTMLElement | null;
  /** The header's buttons, which keep to its right end. */
  tools: Box[];
  pane: Box | null;
  /** A video or a picture in it: sized by the room it has, it grows and shrinks with it rather than at once. */
  medium: Box | null;
  /** The rows' checkboxes, and how far in a row's own content starts. */
  checks: Box[]; indent: number | null;
}

const boxOf = (node: HTMLElement, key = ""): Box => {
  const { left, top, width, height } = node.getBoundingClientRect();
  return { key, node, card: node.dataset.glideCard !== undefined, left, top, width, height };
};
const bottom = (box: Box) => box.top + box.height;
const shows = (box: Box, view: Box) => bottom(box) > view.top && box.top < bottom(view);
const within = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value));

function shotOf(root: HTMLElement, signature: string): Shot {
  const one = (selector: string) => { const node = root.querySelector<HTMLElement>(selector); return node && boxOf(node); };
  const view = one("[data-glide-view]");
  const boxes = new Map<string, Box>();
  const checks: Box[] = [];
  let indent: number | null = null;
  const lists = new Map<Element, boolean>();
  for (const node of root.querySelectorAll<HTMLElement>("[data-glide]")) {
    const box = boxOf(node, node.dataset.glide);
    if (!box.card && node.matches("li")) {
      const list = node.parentElement!;
      if (!lists.has(list)) lists.set(list, getComputedStyle(list).gridTemplateColumns.includes(" "));
      box.card = lists.get(list)!;
    }
    boxes.set(box.key, box);
    if (!view || !shows(box, view)) continue;
    const check = node.querySelector<HTMLElement>("[data-shelf-check]");
    if (check) checks.push(boxOf(check, box.key));
    const face: HTMLElement | null = indent === null ? node.querySelector<HTMLElement>("[data-glide-face]") : null;
    if (face) indent = face.getBoundingClientRect().left - box.left;
  }
  const title = one("[data-glide-title]"), section = one("[data-glide-section]");
  return { signature, view, boxes, checks, indent, title, titled: title && ghost(title, title), section, start: section ? section.left + parseFloat(getComputedStyle(section.node).paddingLeft) : 0, pane: one("[data-glide-pane]"), medium: one("[data-glide-pane] :is(video, [data-shelf-picture] img)"),
    tools: [...root.querySelectorAll<HTMLElement>("[data-glide-tool]")].map((node) => boxOf(node, node.dataset.glideTool)) };
}

/** A copy that only looks like the element. */
function ghost(box: Box, layer: Box): HTMLElement {
  const copy = document.createElement("div");
  copy.className = box.node.className;
  copy.append(...[...box.node.childNodes].map((child) => child.cloneNode(true)));
  for (const el of [copy, ...copy.querySelectorAll<HTMLElement>("*")]) {
    for (const name of el.getAttributeNames()) if (name === "id" || name === "role" || name.startsWith("data-") || name.startsWith("aria-")) el.removeAttribute(name);
    el.classList.remove("motion-enter", "motion-fade");
  }
  Object.assign(copy.style, { position: "absolute", margin: "0", left: `${box.left - layer.left}px`, top: `${box.top - layer.top}px`, width: `${box.width}px`, height: `${box.height}px` });
  return copy;
}

interface GlideProps {
  /** The folder whose list shows (null: the top's), or undefined while there is none. */
  folder: string | null | undefined;
  /** What narrows and orders the list. Another one is another list: it does not travel from the last. */
  scope: string;
  /** Everything else that moves the page: the preview beside it, choosing. */
  layout: string;
  children: ReactNode;
}

/** Wraps the Shelf's columns; its parent is what they are measured in (`position: relative`, clipping sideways). */
export class ShelfGlide extends Component<GlideProps> {
  private readonly layer = createRef<HTMLDivElement>();
  private running = new Set<Animation>();

  private signature(props: GlideProps): string {
    const keys = [...this.layer.current?.parentElement?.querySelectorAll<HTMLElement>("[data-glide]") ?? []].map((node) => node.dataset.glide);
    return [props.folder, props.scope, props.layout, ...keys].join("\n");
  }

  override getSnapshotBeforeUpdate(before: GlideProps): Shot | null {
    const root = this.layer.current?.parentElement;
    return !root || before === this.props || reducedMotion() || typeof root.animate !== "function" ? null : shotOf(root, this.signature(before));
  }

  override componentDidUpdate(before: GlideProps, _state: unknown, was: Shot | null): void {
    // The same rows in the same places (a read that brings nothing new): what is on its way goes on.
    if (!was || was.signature === this.signature(this.props)) return;
    const opacity = new Map(this.running.size ? [...was.boxes].map(([key, box]) => [key, box.node.isConnected ? Number(getComputedStyle(box.node).opacity) : 1]) : []);
    this.stop();
    if (document.hidden) return;
    const now = shotOf(this.layer.current!.parentElement!, "");
    this.columns(was, now);
    if (!was.view || !now.view || !was.boxes.size || !now.boxes.size || before.folder === undefined || this.props.folder === undefined) return;
    if (before.folder !== this.props.folder) this.push(was, now, this.props.folder === null ? -1 : 1);
    else if (before.scope !== this.props.scope) { if (![before, this.props].some(({ scope }) => scope.startsWith("search"))) this.play(now.view.node.querySelector("[data-glide-stage]"), { opacity: [0, 1] }, FADE_IN); }
    else { this.rows(was, now, opacity); this.checkboxes(was, now); }
  }

  override componentWillUnmount(): void { this.stop(); }

  private stop() {
    for (const animation of this.running) animation.cancel();
    this.running.clear();
    this.layer.current?.replaceChildren();
  }

  private play(node: Element | null, frames: PropertyIndexedKeyframes, timing: { duration: number; easing: string; delay?: number }, fill: FillMode = "none") {
    if (!node) return;
    const animation = node.animate(frames, { ...timing, fill });
    this.running.add(animation);
    animation.addEventListener("finish", () => {
      // The copies hold their last frame until everything has arrived.
      if ([...this.running].every((other) => other.playState === "finished")) this.stop();
    });
  }
  private slide(node: Element | null, x: number, y = 0, toX = 0, toY = 0, fill?: FillMode) {
    if (Math.abs(x - toX) + Math.abs(y - toY) >= 0.5) this.play(node, { transform: [`translate(${x}px, ${y}px)`, `translate(${toX}px, ${toY}px)`] }, SPRING, fill);
  }

  /** A box over `area` that copies go in, clipped to it. */
  private stage(area: Box): HTMLElement {
    const root = boxOf(this.layer.current!.parentElement!);
    const stage = document.createElement("div");
    Object.assign(stage.style, { position: "absolute", overflow: "hidden", left: `${area.left - root.left}px`, top: `${area.top - root.top}px`, width: `${area.width}px`, height: `${area.height}px` });
    this.layer.current!.append(stage);
    return stage;
  }

  /** The list giving the preview room, and taking it back; the list leaving and coming back as a panel beside the Shelf narrows it. */
  private columns(was: Shot, now: Shot) {
    if (was.section && now.section) {
      const dx = was.start - now.start;
      this.slide(now.section.node, dx);
      for (const tool of now.tools) {
        const from = was.tools.find((t) => t.key === tool.key);
        // Across the preview on its way in: they fade in where they go instead.
        if (from && Math.abs(from.left - tool.left - dx) >= 1) this.play(tool.node, { opacity: [0, 1] }, FADE_IN);
      }
      return;
    }
    if (was.pane && now.pane && was.pane.node === now.pane.node) {
      const dx = was.pane.left - now.pane.left, { medium } = now;
      this.slide(now.pane.node, dx);
      if (medium && medium.node === was.medium?.node && medium.width > 0 && was.medium.width > 0) this.play(medium.node, { transformOrigin: ["0 0", "0 0"],
        transform: [`translate(${was.medium.left - medium.left - dx}px, ${was.medium.top - medium.top}px) scale(${was.medium.width / medium.width})`, "translate(0px, 0px) scale(1)"] }, SPRING);
    }
    if (was.section && was.view) {
      const out = this.stage(was.section);
      const inner = document.createElement("div");
      Object.assign(inner.style, { position: "absolute", inset: "0" });
      const rows = [...was.boxes.values()].filter((box) => shows(box, was.view!));
      inner.append(...[...was.title ? [was.title] : [], ...rows].map((box) => ghost(box, was.section!)));
      out.append(inner);
      if (now.pane && was.pane) this.slide(inner, 0, 0, now.pane.left - was.pane.left, 0, "forwards");
      this.play(inner, { opacity: [1, 0] }, FADE_OUT, "forwards");
    } else if (now.section && was.pane && now.pane) {
      this.slide(now.section.node, was.pane.left - now.pane.left);
      this.play(now.section.node, { opacity: [0, 1] }, FADE_IN);
    }
  }

  /** Another folder's list: `way` 1 comes in from the right (into a folder), -1 from the left. */
  private push(was: Shot, now: Shot, way: 1 | -1) {
    const by = Math.round(Math.min(PUSH_PX, was.view!.width * PUSH)) * way;
    // As wide as the column, its margins too: what goes out does not stop short at the list's edge.
    const area: Box = was.section ? { ...was.view!, left: was.section.left, width: was.section.width } : was.view!;
    const out = this.stage(area);
    const inner = document.createElement("div");
    Object.assign(inner.style, { position: "absolute", inset: "0" });
    inner.append(...[...was.boxes.values()].filter((box) => shows(box, was.view!)).map((box) => ghost(box, area)));
    out.append(inner);
    this.slide(inner, 0, 0, -by, 0, "forwards");
    this.play(inner, { opacity: [1, 0] }, FADE_OUT, "forwards");
    const list = now.view!.node.querySelector("[data-glide-stage]");
    this.slide(list, by);
    this.play(list, { opacity: [0, 1] }, FADE_IN);
    if (was.title && was.titled && now.title) {
      const title = was.titled;
      this.stage(was.title).append(title);
      this.slide(title, 0, 0, -TITLE_PX * way, 0, "forwards");
      this.play(title, { opacity: [1, 0] }, FADE_OUT, "forwards");
      this.slide(now.title.node, TITLE_PX * way);
      this.play(now.title.node, { opacity: [0, 1] }, FADE_IN);
    }
  }

  /**
   * Rows gone, new and moved in one list. Rows stay apart by what is between them on screen, so a change that
   * comes mid-way carries on from there; one that would travel further than the list is high travels that far.
   */
  private rows(was: Shot, now: Shot, opacity: ReadonlyMap<string, number>) {
    const out = [...was.boxes.values()].some((box) => !now.boxes.has(box.key)) ? this.stage(was.view!) : null;
    this.rowsKept(was, now, opacity);
    for (const box of was.boxes.values()) if (box.card && !now.boxes.has(box.key) && shows(box, was.view!)) {
      const copy = ghost(box, was.view!);
      out!.append(copy);
      this.play(copy, { opacity: [opacity.get(box.key) ?? 1, 0] }, FADE_OUT, "forwards");
      this.play(copy, { transform: ["none", `scale(${CARD_SCALE})`] }, SPRING, "forwards");
    }
    for (const missing of runsMissing(now.boxes, was.boxes)) this.runOpens(was, now, missing);
    for (const missing of runsMissing(was.boxes, now.boxes)) this.runCloses(was, now, opacity, missing, out!);
  }

  /** The rows of `now`: a new card comes in, the rest move from where they were. */
  private rowsKept(was: Shot, now: Shot, opacity: ReadonlyMap<string, number>) {
    const view = now.view!, far = view.height;
    const sideways = was.section && now.section ? was.start - now.start : 0;
    for (const box of now.boxes.values()) {
      const from = was.boxes.get(box.key);
      if (!from) {
        if (box.card && shows(box, view)) { this.play(box.node, { opacity: [0, 1] }, { ...FADE_IN, delay: CARD_WAIT_MS }, "backwards"); this.play(box.node, { transform: [`scale(${CARD_SCALE})`, "none"] }, SPRING); }
        continue;
      }
      // Either way: a list may go between one column and two.
      const card = box.card || from.card;
      const dy = from.top - box.top, dx = card ? from.left - box.left - sideways : 0;
      const at = opacity.get(box.key) ?? 1;
      // To another line of the grid or the tags: not across the others, but out of one place and into the other.
      if (card && Math.abs(dx) >= 1 && Math.abs(dy) >= 1) { if (shows(box, view)) this.play(box.node, { opacity: [at < 1 ? at : 0, 1] }, FADE_IN); continue; }
      if (shows(box, view)) this.slide(box.node, within(dx, view.width), within(dy, far));
      else if (shows(from, was.view!)) this.slide(box.node, dx, dy, 0, dy - within(dy, far));
      if (at < 1 && shows(box, view)) this.play(box.node, { opacity: [at, 1] }, FADE_IN);
    }
  }

  /** A run of rows new in `now`, uncovered in its place, from what of it was uncovered already. */
  private runOpens(was: Shot, now: Shot, { run, before, after }: Run<Box>) {
    const view = now.view!, far = view.height;
    const top = run[0]!.top, height = bottom(run.at(-1)!) - top;
    // What of it is uncovered already: more than nothing when it was still closing.
    const open = within(Math.max(0, gap(was, before, after) - (gap(now, before, after) - height)), height);
    const end = open + within(height - open, far), along = within(moved(was, now.boxes.get(before)!), far);
    for (const box of run) {
      if (!shows(box, view)) continue;
      const under = bottom(box) - top;
      this.play(box.node, { clipPath: [clip(under - open), clip(under - end)] }, SPRING);
      this.play(box.node, { opacity: [open / height, 1] }, FADE_IN);
      this.slide(box.node, 0, along);
    }
  }

  /** A run of rows gone from `now`: a copy of what of it was on screen closes, in `out`. */
  private runCloses(was: Shot, now: Shot, opacity: ReadonlyMap<string, number>, { run, before, after }: Run<Box>, out: HTMLElement) {
    const seen = run.filter((box) => shows(box, was.view!));
    if (!seen.length) return;
    const far = now.view!.height;
    const open = Math.min(far, Math.max(0, gap(was, before, after) - gap(now, before, after)));
    const copies = document.createElement("div");
    const area: Box = { ...was.view!, top: seen[0]!.top, height: bottom(seen.at(-1)!) - seen[0]!.top };
    Object.assign(copies.style, { position: "absolute", left: "0", top: `${area.top - was.view!.top}px`, width: `${area.width}px`, height: `${area.height}px` });
    copies.append(...seen.map((box) => ghost(box, area)));
    out.append(copies);
    const under = bottom(area) - run[0]!.top;
    this.play(copies, { clipPath: [clip(under - open), clip(under)] }, SPRING, "forwards");
    this.play(copies, { opacity: [Math.min(...seen.map((box) => opacity.get(box.key) ?? 1)), 0] }, FADE_IN, "forwards");
    this.slide(copies, 0, 0, 0, -within(moved(was, now.boxes.get(before)!), far), "forwards");
  }

  /** Choosing begins or ends: the checkboxes fade, and the rows' content makes room for them. */
  private checkboxes(was: Shot, now: Shot) {
    if (!!was.checks.length === !!now.checks.length) return;
    for (const check of now.checks) { this.play(check.node, { opacity: [0, 1] }, FADE_IN); this.play(check.node, { transform: ["scale(0.8)", "none"] }, SPRING); }
    if (was.checks.length) {
      const out = this.stage(was.view!);
      for (const check of was.checks) { const copy = ghost(check, was.view!); out.append(copy); this.play(copy, { opacity: [1, 0] }, FADE_OUT, "forwards"); }
    }
    if (was.indent === null || now.indent === null) return;
    const seen = (box: Box) => { const from = was.boxes.get(box.key); return shows(box, now.view!) || (!!from && shows(from, was.view!)); };
    for (const box of now.boxes.values()) if (seen(box)) for (const face of box.node.querySelectorAll("[data-glide-face]")) this.slide(face, was.indent - now.indent);
  }

  override render() {
    return <>{this.props.children}<div ref={this.layer} aria-hidden="true" inert data-glide-layer="" className="pointer-events-none absolute inset-0 overflow-hidden" /></>;
  }
}

/** How far `box` moved up since `was` (0 for one new). */
const moved = (was: Shot, box: Box) => { const from = was.boxes.get(box.key); return from ? from.top - box.top : 0; };
/** Uncovered down to `under` px from its lower edge; the sides stay open for a focus ring. */
const clip = (under: number) => `inset(-4px -8px ${under.toFixed(1)}px -8px)`;
const gap = (shot: Shot, before: string, after: string) => shot.boxes.get(after)!.top - bottom(shot.boxes.get(before)!);

/** Rows next to each other that one list has and the other lacks, between two rows both have. */
interface Run<B> { run: B[]; before: string; after: string }
/** The rows of `boxes` that `other` lacks, in runs, each with the rows around it that both have. The list's two ends are in both. */
export function runsMissing<B extends { key: string; card: boolean }>(boxes: ReadonlyMap<string, B>, other: ReadonlyMap<string, B>): Array<Run<B>> {
  const out: Array<Run<B>> = [];
  let run: B[] = [], before: string | null = null;
  for (const box of boxes.values()) {
    if (box.card) continue;
    if (!other.has(box.key)) { run.push(box); continue; }
    if (run.length && before !== null) out.push({ run, before, after: box.key });
    run = [];
    before = box.key;
  }
  return out;
}
