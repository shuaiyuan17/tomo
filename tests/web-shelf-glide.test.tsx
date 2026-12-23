// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { runsMissing, ShelfGlide } from "../web/src/shelf/glide.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** happy-dom lays nothing out: an element is where its `data-box` ("left,top,width,height") says. */
const at = (left: number, top: number, width: number, height: number) => ({ "data-box": [left, top, width, height].join() });
interface Played { on: string; node: Element; frames: Record<string, string[] | number[]>; delay: number; finish: () => void }
let played: Played[];
let root: Root;
let host: HTMLElement;
beforeEach(() => {
  played = [];
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const [x = 0, y = 0, width = 0, height = 0] = (this.getAttribute("data-box") ?? "").split(",").map(Number);
    return new DOMRect(x, y, width, height);
  });
  Element.prototype.animate = function (this: Element, frames: unknown, timing: { delay?: number }) {
    const animation = { playState: "running", cancel() { this.playState = "idle"; }, addEventListener(_: string, done: () => void) { finished = done; } };
    let finished = () => {};
    played.push({ on: this.getAttribute("data-glide") ?? this.getAttribute("data-name") ?? "copy", node: this, frames: frames as Played["frames"], delay: timing.delay ?? 0,
      finish: () => { animation.playState = "finished"; finished(); } });
    return animation as unknown as Animation;
  } as unknown as typeof Element.prototype.animate;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete (Element.prototype as Partial<Element>).animate;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const ROW = 50;
/** A list 400 px high of rows 50 px high; `lead` px are above it (the selection bar), `choosing` moves a row's content. */
function List({ rows, lead = 0, choosing = false, left = 40, title = "Shelf" }: { rows: string[]; lead?: number; choosing?: boolean; left?: number; title?: string }) {
  return <section data-glide-section="" data-name="section" {...at(left - 40, 0, 600, 440)} style={{ paddingLeft: "40px" }}>
    <h1 data-glide-title="" data-name="title" {...at(left, 0, 200, 40)}>{title}</h1>
    <div data-glide-view="" {...at(left, 40, 520, 400)}><div data-glide-stage="" data-name="stage">
      <div data-glide="start" {...at(left, 40 + lead, 520, 0)} />
      {rows.map((name, i) => <div key={name} id={name} data-shelf-path={name} data-glide={name} {...at(left, 40 + lead + i * ROW, 520, ROW)}>
        {choosing && <i data-shelf-check="" data-name={`check ${name}`} {...at(left, 40 + lead + i * ROW, 20, 20)} />}
        <b data-glide-face="" data-name={`face ${name}`} {...at(left + (choosing ? 32 : 0), 40 + lead + i * ROW, 36, 36)}>{name}</b></div>)}
      <div data-glide="end" {...at(left, 40 + lead + rows.length * ROW, 520, 0)} />
    </div></div>
  </section>;
}
const show = (children: ReactNode, { folder = null as string | null | undefined, scope = "list", layout = "" } = {}) =>
  act(() => root.render(<div {...at(0, 0, 1000, 440)}><ShelfGlide folder={folder} scope={scope} layout={layout}>{children}</ShelfGlide></div>));
const of = (on: string, property: string) => played.filter((p) => p.on === on && p.frames[property]).map((p) => p.frames[property]);
const layer = () => host.querySelector("[data-glide-layer]")!;

describe("the Shelf's list as it changes", () => {
  it("the first list, and one that brings nothing new, play nothing", () => {
    show(<List rows={["a", "b"]} />);
    show(<List rows={["a", "b"]} />);
    expect(played).toEqual([]);
  });

  it("a row gone: those under it start where they were, and a copy without its names closes", () => {
    show(<List rows={["a", "b", "c"]} />);
    show(<List rows={["a", "c"]} />);
    expect(of("a", "transform")).toEqual([]);
    expect(of("c", "transform")).toEqual([["translate(0px, 50px)", "translate(0px, 0px)"]]);
    expect(of("copy", "clipPath")).toEqual([["inset(-4px -8px 0.0px -8px)", "inset(-4px -8px 50.0px -8px)"]]);
    expect(layer().textContent).toBe("b");
    expect(layer().querySelector("[id], [data-shelf-path], [data-glide]")).toBeNull();
    // Gone once everything has arrived, not before.
    const all = [...played];
    for (const animation of all.slice(1)) animation.finish();
    expect(layer().childElementCount).toBe(1);
    all[0]!.finish();
    expect(layer().childElementCount).toBe(0);
  });

  it("a row back is uncovered in its place as the others make room", () => {
    show(<List rows={["a", "c"]} />);
    show(<List rows={["a", "b", "c"]} />);
    expect(of("c", "transform")).toEqual([["translate(0px, -50px)", "translate(0px, 0px)"]]);
    expect(of("b", "clipPath")).toEqual([["inset(-4px -8px 50.0px -8px)", "inset(-4px -8px 0.0px -8px)"]]);
    expect(of("b", "opacity")).toEqual([[0, 1]]);
  });

  it("only rows on screen move, and none further than the list is high", () => {
    const many = Array.from({ length: 100 }, (_, i) => `n${i}`);
    show(<List rows={["a", "z"]} />);
    show(<List rows={["a", ...many, "z"]} />);
    // Seven under "a" fit in 400 px.
    expect(played.filter((p) => p.on.startsWith("n") && p.frames.clipPath)).toHaveLength(7);
    expect(of("z", "transform")).toEqual([["translate(0px, -5000px)", "translate(0px, -4600px)"]]);
  });

  it("rows gone below the list's end copy nothing; those that move on screen glide only as far as the list is high", () => {
    const many = Array.from({ length: 20 }, (_, i) => `n${i}`);
    show(<List rows={many} />);
    show(<List rows={many.filter((n) => n !== "n15" && n !== "n16")} />);
    expect(of("copy", "clipPath")).toEqual([]);
    expect(layer().textContent).toBe("");
    expect(played.filter((p) => p.frames.transform).map((p) => p.on)).toEqual([]);
  });

  it("a card to another line of the grid off screen fades nowhere; one on screen that was half there fades from there", () => {
    const grid = (cards: Array<[string, number, number]>) => <div data-glide-view="" {...at(0, 0, 400, 200)}>
      <div data-glide="start" {...at(0, 0, 400, 0)} />
      {cards.map(([key, x, y]) => <div key={key} data-glide={key} data-glide-card="" {...at(x, y, 90, 90)}>{key}</div>)}
      <div data-glide="end" {...at(0, 600, 400, 0)} /></div>;
    show(grid([["a", 0, 0], ["b", 100, 300], ["c", 200, 300]]));
    show(grid([["a", 100, 0], ["c", 0, 400], ["b", 200, 300]]));
    expect(of("c", "opacity")).toEqual([]);
    expect(of("a", "transform")).toEqual([["translate(-100px, 0px)", "translate(0px, 0px)"]]);
    expect(of("b", "transform")).toEqual([]);
  });

  it("another folder pushes in from the right, the old title and rows out to the left; back is the other way", () => {
    show(<List rows={["a"]} />);
    show(<List key="Trip" rows={["t"]} title="Trip" />, { folder: "Trip" });
    expect(of("stage", "transform")).toEqual([["translate(156px, 0px)", "translate(0px, 0px)"]]);
    expect(layer().textContent).toBe("aShelf");
    played = [];
    show(<List rows={["a"]} />, { folder: null });
    expect(of("stage", "transform")).toEqual([["translate(-156px, 0px)", "translate(0px, 0px)"]]);
  });

  it("another order or type fades in; the words of a search change it at once", () => {
    show(<List rows={["a", "b"]} />);
    show(<List rows={["b", "a"]} />, { scope: "list name" });
    expect(played.map((p) => [p.on, p.frames])).toEqual([["stage", { opacity: [0, 1] }]]);
    played = [];
    show(<List rows={["a"]} />, { scope: "search a" });
    expect(played).toEqual([]);
  });

  it("choosing: the checkboxes fade in and the rows' content makes room, and back", () => {
    show(<List rows={["a"]} />);
    show(<List rows={["a"]} choosing lead={40} />, { layout: "choosing" });
    expect(of("check a", "opacity")).toEqual([[0, 1]]);
    expect(of("face a", "transform")).toEqual([["translate(-32px, 0px)", "translate(0px, 0px)"]]);
    expect(of("a", "transform")).toEqual([["translate(0px, -40px)", "translate(0px, 0px)"]]);
    played = [];
    show(<List rows={["a"]} />);
    expect(of("face a", "transform")).toEqual([["translate(32px, 0px)", "translate(0px, 0px)"]]);
    expect(of("copy", "opacity")).toEqual([[1, 0]]);
  });

  it("a grid's cards move on their own, fade to another line, and a new one waits for its place", () => {
    const grid = (cards: Array<[string, number, number]>) => <div data-glide-view="" {...at(0, 0, 400, 400)}>
      <div data-glide="start" {...at(0, 0, 400, 0)} />
      {cards.map(([key, x, y]) => <div key={key} data-glide={key} data-glide-card="" {...at(x, y, 90, 90)}>{key}</div>)}
      <div data-glide="end" {...at(0, 300, 400, 0)} /></div>;
    show(grid([["a", 0, 0], ["b", 100, 0], ["c", 0, 100]]));
    show(grid([["b", 0, 0], ["c", 100, 0], ["d", 0, 100]]));
    expect(of("b", "transform")).toEqual([["translate(100px, 0px)", "translate(0px, 0px)"]]);
    expect(of("c", "transform")).toEqual([]);
    expect(of("c", "opacity")).toEqual([[0, 1]]);
    expect(played.find((p) => p.on === "d" && p.frames.opacity)!.delay).toBeGreaterThan(0);
    expect(layer().textContent).toBe("a");
  });

  it("the list goes and comes back beside the same preview: both glide, and its video grows with it", () => {
    const pane = (left: number, width: number) => <div key="pane" data-glide-pane="" data-name="pane" {...at(left, 0, 1000 - left, 440)}><video data-name="video" {...at(left + 20, 100, width, width / 2)} /></div>;
    show([<List key="list" rows={["a"]} />, pane(600, 300)]);
    show([null, pane(0, 600)], { layout: "alone" });
    expect(of("pane", "transform")).toEqual([["translate(600px, 0px)", "translate(0px, 0px)"]]);
    expect(of("video", "transform")).toEqual([["translate(0px, 0px) scale(0.5)", "translate(0px, 0px) scale(1)"]]);
    expect(layer().textContent).toBe("Shelfa");
    played = [];
    show([<List key="list" rows={["a"]} />, pane(600, 300)]);
    expect(of("section", "transform")).toEqual([["translate(-600px, 0px)", "translate(0px, 0px)"]]);
    expect(of("pane", "transform")).toEqual([["translate(-600px, 0px)", "translate(0px, 0px)"]]);
  });

  it("the list giving a preview room starts from where its content was", () => {
    show(<List rows={["a"]} left={200} />);
    show(<List rows={["a"]} left={40} />, { layout: "open" });
    expect(of("section", "transform")).toEqual([["translate(160px, 0px)", "translate(0px, 0px)"]]);
  });

  it("with reduced motion nothing plays and no copy is made", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    show(<List rows={["a", "b", "c"]} />);
    show(<List rows={["a", "c"]} />);
    show(<List key="Trip" rows={["t"]} />, { folder: "Trip" });
    expect(played).toEqual([]);
    expect(layer().childElementCount).toBe(0);
  });
});

const list = (...keys: string[]) => new Map(keys.map((key) => [key, { key, card: key.startsWith("card") }]));
const runs = (boxes: ReturnType<typeof list>, other: ReturnType<typeof list>) => runsMissing(boxes, other).map(({ run, before, after }) => [before, run.map((box) => box.key).join(), after]);

describe("what left, between what stayed", () => {
  it("neighbours that go together are one run; ones apart are their own", () => {
    expect(runs(list("start", "a", "b", "c", "d", "end"), list("start", "c", "end"))).toEqual([["start", "a,b", "c"], ["c", "d", "end"]]);
  });
  it("a whole list has its two ends around it, and nothing gone is no run", () => {
    expect(runs(list("start", "a", "b", "end"), list("start", "end"))).toEqual([["start", "a,b", "end"]]);
    expect(runs(list("start", "a", "end"), list("start", "a", "end"))).toEqual([]);
  });
  it("cards move on their own: they are in no run and bound none", () => {
    expect(runs(list("start", "card1", "h", "card2", "end"), list("start", "end"))).toEqual([["start", "h", "end"]]);
  });
});
