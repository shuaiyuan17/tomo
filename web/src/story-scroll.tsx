import { Component, type ReactNode, type RefObject } from "react";
import type { TaskStory } from "./task-story.js";

/** How near its end (px) a page still follows what is said there. */
const NEAR_END = 48;
/** Marks one item of the page (its key), for the page to be brought to. */
const ITEM = "data-story-item";
/** Read as one piece: what is inside is not looked into. */
const LEAF = "p, h1, h2, h3, h4, h5, h6, pre, tr, button, [data-line]";

/** `offset`: from the top of what scrolls, so scrolling does not change it. */
interface Line { element: Element; offset: number }
/** Where everything was after the last change, and how far it is scrolled. */
interface Place {
  lines: Line[]; top: number; height: number; room: number; scrollTop: number;
  /** Pressed by its reader, who has not scrolled since. */
  pressed?: Line;
  /** What a browser that scrolls by whole pixels could not put back: made up the next time, or many small changes would add up. */
  owed: number;
  /** It changed while nobody could see it. */
  away?: boolean;
}

/**
 * Every line of the page, as small a piece as a paragraph: a decision put in above a paragraph inside an
 * opened section moves it as much as a new row outside does.
 */
function linesOf(scroller: HTMLElement, top: number, scrollTop: number): Line[] {
  const lines: Line[] = [];
  const visit = (parent: Element) => {
    for (const element of parent.children) {
      if (element.childElementCount > 0 && !element.matches(LEAF)) { visit(element); continue; }
      const box = element.getBoundingClientRect();
      if (box.height > 0) lines.push({ element, offset: box.top - top + scrollTop });
    }
  };
  visit(scroller);
  return lines;
}

/** What its reader has in view, first what must stay most: what they pressed, then the lines that start in view, then the one cut by its top edge. */
function* inView({ lines, scrollTop, room, pressed }: Place): Generator<Line> {
  if (pressed) yield pressed;
  let first = lines.findIndex((line) => line.offset >= scrollTop - 1);
  if (first < 0) first = lines.length;
  for (let i = first; i < lines.length && lines[i]!.offset < scrollTop + room; i++) yield lines[i]!;
  for (let i = first - 1; i >= 0; i--) yield lines[i]!;
}

export interface StoryScrollProps {
  scroller: RefObject<HTMLElement | null>;
  /** What the page is drawn from: a commit that changes none of these is not looked at. */
  drawn: readonly unknown[];
  story: TaskStory | undefined;
  /** The messages on their way, by request id. */
  sending: readonly string[];
  /** Opened at its end: a question, or a message on its way, is there. */
  opensAtEnd: boolean;
  /** A report came while its reader was elsewhere on the page. */
  onReportMissed: () => void;
  children: ReactNode;
}

/** Brings an item of the page to the top of its view. */
export function showItem(scroller: HTMLElement, key: string): HTMLElement | undefined {
  const item = [...scroller.querySelectorAll<HTMLElement>(`[${ITEM}]`)].find((element) => element.dataset.storyItem === key);
  if (item) scroller.scrollTop += item.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  return item;
}

/**
 * Keeps an opened task's page still under its reader: what is at the top of the view is put back where it
 * was after a commit that changes the page (the header growing above included), and after a change of
 * size no commit makes (the rail's width, a picture that loads, the message box). Where things are is
 * measured after each of those, and never while it is scrolled. The end is followed only by a reader who
 * is there, a new report is shown from its start, and a message sent from here goes to its own place at
 * the end.
 */
export class StoryScroll extends Component<StoryScrollProps> {
  #place: Place | undefined;
  #owed = 0;
  #unwatch: (() => void) | undefined;

  override componentDidMount(): void {
    const scroller = this.props.scroller.current;
    if (!scroller) return;
    this.#look(scroller);
    if (typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(() => {
      if (scroller.clientHeight === 0) return;
      if (this.#place) this.#hold(scroller, this.#place);
      this.#look(scroller, this.#place?.pressed);
    });
    sizes.observe(scroller);
    if (scroller.lastElementChild) sizes.observe(scroller.lastElementChild);
    const scrolled = () => {
      if (!this.#place || scroller.scrollTop === this.#place.scrollTop) return;
      this.#place.scrollTop = scroller.scrollTop;
      this.#place.owed = 0;
      delete this.#place.pressed;
    };
    // What is pressed stays under the pointer while it opens or closes, at the end of the page too.
    const pressed = (event: Event) => {
      const button = event.target instanceof Element ? event.target.closest("button") : null;
      if (button && this.#place) this.#place.pressed = { element: button, offset: button.getBoundingClientRect().top - this.#place.top + this.#place.scrollTop };
    };
    scroller.addEventListener("scroll", scrolled, { passive: true });
    scroller.addEventListener("click", pressed, true);
    this.#unwatch = () => { sizes.disconnect(); scroller.removeEventListener("scroll", scrolled); scroller.removeEventListener("click", pressed, true); };
  }
  override componentWillUnmount(): void { this.#unwatch?.(); }

  #look(scroller: HTMLElement, pressed?: Line): void {
    if (scroller.clientHeight === 0) return;
    const { top } = scroller.getBoundingClientRect(), { scrollTop, scrollHeight: height, clientHeight: room } = scroller;
    this.#place = { lines: linesOf(scroller, top, scrollTop), top, height, room, scrollTop, owed: this.#owed,
      ...(pressed?.element.isConnected ? { pressed: { element: pressed.element, offset: pressed.element.getBoundingClientRect().top - top + scrollTop } } : {}) };
    this.#owed = 0;
  }
  /** Puts back what the reader had in view; at the end, as far from it as they were. */
  #hold(scroller: HTMLElement, place: Place): void {
    const fromEnd = place.height - place.scrollTop - place.room;
    if (place.scrollTop > 0 && fromEnd < NEAR_END && !place.pressed && !place.away) { scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight - fromEnd; return; }
    this.#putBack(scroller, place);
  }
  #putBack(scroller: HTMLElement, place: Place): void {
    for (const { element, offset } of inView(place)) {
      if (!element.isConnected) continue;
      const box = element.getBoundingClientRect();
      if (box.height === 0) continue;
      const moved = box.top - (offset - place.scrollTop + place.top) + place.owed, before = scroller.scrollTop;
      scroller.scrollTop = before + moved;
      const left = moved - (scroller.scrollTop - before);
      this.#owed = Math.abs(left) < 1 ? left : 0;
      return;
    }
  }

  override getSnapshotBeforeUpdate(prev: StoryScrollProps): boolean {
    const scroller = this.props.scroller.current;
    if (!scroller || this.props.drawn.every((value, i) => value === prev.drawn[i])) return false;
    // Scrolled since with its event still to come, or moved as a whole.
    if (this.#place && scroller.clientHeight > 0) Object.assign(this.#place, { scrollTop: scroller.scrollTop, top: scroller.getBoundingClientRect().top });
    return true;
  }
  override componentDidUpdate(prev: StoryScrollProps, _state: unknown, changed: boolean): void {
    const scroller = this.props.scroller.current;
    if (!changed || !scroller) return;
    // Under one of its own tasks the page is hidden: there is nobody at its end.
    const hidden = scroller.clientHeight === 0;
    if (hidden && this.#place) this.#place.away = true;
    this.#follow(prev, scroller, hidden);
    this.#look(scroller);
  }
  #follow(prev: StoryScrollProps, scroller: HTMLElement, hidden: boolean): void {
    const { story, sending, opensAtEnd, onReportMissed } = this.props;
    const place = this.#place;
    const toEnd = () => { scroller.scrollTop = scroller.scrollHeight; };
    if (sending.some((id) => !prev.sending.includes(id))) { toEnd(); return; }
    if (!prev.story) { if (story && opensAtEnd) toEnd(); return; }
    const nearEnd = !hidden && !!place && place.height - place.scrollTop - place.room < NEAR_END;
    const known = new Set(prev.story.items.map((item) => item.key));
    const came = story?.items.filter((item) => !known.has(item.key)) ?? [];
    const report = came.find((item) => item.kind === "report" && item.key === story?.latestReport);
    if (report && !nearEnd) onReportMissed();
    if (nearEnd && came.length > 0) {
      if (report) showItem(scroller, report.key); else toEnd();
      return;
    }
    if (place && !hidden) this.#putBack(scroller, place);
  }
  override render(): ReactNode { return this.props.children; }
}
