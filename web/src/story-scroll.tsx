import { Component, type ReactNode, type RefObject } from "react";

/** How near its end (px) a page still follows what is said there. */
const NEAR_END = 48;
/** Read as one piece: what is inside is not looked into. */
const LEAF = "p, h1, h2, h3, h4, h5, h6, pre, tr, button, [data-line]";

/** `offset`: from the top of what scrolls, so scrolling does not change it. */
interface Line { element: Element; offset: number }
/** Where everything was after the last change, and how far it is scrolled. */
interface Place {
  lines: Line[]; top: number; height: number; room: number; scrollTop: number;
  /** Pressed by its reader, or where the keyboard was put, and not scrolled since. */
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
  /** The items of what scrolls, by key: one that was not there before has come. */
  story: { readonly items: readonly { readonly key: string }[] } | undefined;
  /** The messages on their way, by request id. */
  sending: readonly string[];
  /** Opened at its end: a question, or a message on its way, is there. */
  opensAtEnd: boolean;
  /** How the page is laid out around what scrolls (in tabs and which one is shown, or beside another part). When it changes, what scrolls begins elsewhere on the screen, or is back in sight: a line keeps its place in it, not on the screen. */
  frame?: unknown;
  children: ReactNode;
}

/** Scrolls by `by`, and says by how much it could not. Nothing is written when there is nothing to do: in Safari a write ends the scroll under the reader's finger. */
function scrollBy(scroller: HTMLElement, by: number): number {
  if (Math.abs(by) < 1) return by;
  const before = scroller.scrollTop;
  scroller.scrollTop = before + by;
  return by - (scroller.scrollTop - before);
}
const lastTop = (scroller: HTMLElement): number => scroller.scrollHeight - scroller.clientHeight;
/**
 * Pulled past its top or its end, and on its way back (Safari): it is not to be scrolled. Past its end only
 * because it has just become shorter is no bounce: it was not before (`place`).
 */
const bounces = (scroller: HTMLElement, place: Place | undefined): boolean => scroller.scrollTop < 0
  || (scroller.scrollTop > lastTop(scroller) + 1 && !!place && place.scrollTop > place.height - place.room + 1);

/**
 * Keeps an opened task's page still under its reader: what is at the top of the view is put back where it
 * was after a commit that changes the page (the header growing above included), and after a change of
 * size no commit makes (the rail's width, a picture that loads, the message box). Where things are is
 * measured after each of those, and never while it is scrolled. The end is followed only by a reader who
 * is there, and a message sent from here goes to its own place at the end.
 */
export class StoryScroll extends Component<StoryScrollProps> {
  #place: Place | undefined;
  #owed = 0;
  /** Changed while it bounced: to be answered once it is back. `prev`: before the first commit since. */
  #due: { prev: StoryScrollProps | undefined } | undefined;
  #unwatch: (() => void) | undefined;

  override componentDidMount(): void {
    const scroller = this.props.scroller.current;
    if (!scroller) return;
    this.#look(scroller);
    if (typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(() => {
      if (scroller.clientHeight === 0) return;
      this.#answer(scroller);
    });
    sizes.observe(scroller);
    if (scroller.lastElementChild) sizes.observe(scroller.lastElementChild);
    const scrolled = () => {
      // Brought to its end by having become shorter, told before the change of size is (Safari): its reader has not scrolled.
      if (this.#place && !this.#due && scroller.scrollHeight < this.#place.height && scroller.scrollTop >= lastTop(scroller) - 1) return;
      if (this.#place && scroller.scrollTop !== this.#place.scrollTop) {
        this.#place.scrollTop = scroller.scrollTop;
        this.#place.owed = 0;
        delete this.#place.pressed;
      }
      if (this.#due) this.#answer(scroller);
    };
    // What is pressed stays under the pointer while it opens or closes, at the end of the page too. So does what the
    // keyboard is put on: a report led to on a page too short to have scrolled is being read, though the page is at its top.
    const pressed = (event: Event) => {
      const button = event.target instanceof Element ? event.target.closest("button") : null;
      if (button && !this.#place) this.#look(scroller);
      if (button && this.#place) this.#place.pressed = { element: button, offset: button.getBoundingClientRect().top - this.#place.top + this.#place.scrollTop };
    };
    scroller.addEventListener("scroll", scrolled, { passive: true });
    scroller.addEventListener("click", pressed, true);
    scroller.addEventListener("focusin", pressed);
    this.#unwatch = () => { sizes.disconnect(); scroller.removeEventListener("scroll", scrolled); scroller.removeEventListener("click", pressed, true); scroller.removeEventListener("focusin", pressed); };
  }
  override componentWillUnmount(): void { this.#unwatch?.(); }

  /** After a change of size, or after a commit (`prev`: the props before it). */
  #answer(scroller: HTMLElement, prev = this.#due?.prev): void {
    if (bounces(scroller, this.#place)) { this.#due = { prev }; return; }
    this.#due = undefined;
    if (prev) this.#follow(prev, scroller);
    else if (this.#place) this.#hold(scroller, this.#place);
    this.#look(scroller, prev ? undefined : this.#place?.pressed);
  }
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
    if (place.scrollTop > 0 && fromEnd < NEAR_END && !place.pressed && !place.away) { scrollBy(scroller, lastTop(scroller) - fromEnd - scroller.scrollTop); return; }
    this.#putBack(scroller, place);
  }
  #putBack(scroller: HTMLElement, place: Place): void {
    // At its top its reader has read nothing yet: what comes in there is seen, not scrolled past.
    if (place.scrollTop <= 0 && !place.pressed) return;
    for (const { element, offset } of inView(place)) {
      if (!element.isConnected) continue;
      const box = element.getBoundingClientRect();
      if (box.height === 0) continue;
      const left = scrollBy(scroller, box.top - (offset - place.scrollTop + place.top) + place.owed);
      this.#owed = Math.abs(left) < 1 ? left : 0;
      return;
    }
  }

  override getSnapshotBeforeUpdate(prev: StoryScrollProps): boolean {
    const scroller = this.props.scroller.current;
    if (!scroller || this.props.drawn.every((value, i) => value === prev.drawn[i])) return false;
    // Scrolled since with its event still to come, or moved as a whole.
    if (this.#place && !this.#due && scroller.clientHeight > 0) Object.assign(this.#place, { scrollTop: scroller.scrollTop, top: scroller.getBoundingClientRect().top });
    return true;
  }
  override componentDidUpdate(prev: StoryScrollProps, _state: unknown, changed: boolean): void {
    const scroller = this.props.scroller.current;
    if (!scroller) return;
    if (prev.frame !== this.props.frame && this.#place && scroller.clientHeight > 0) {
      this.#place.top = scroller.getBoundingClientRect().top;
      if (!changed) this.#answer(scroller);
    }
    if (!changed) return;
    // Under one of its own tasks the page is hidden: there is nobody at its end.
    if (scroller.clientHeight === 0 && this.#place) this.#place.away = true;
    this.#answer(scroller, this.#due?.prev ?? prev);
  }
  #follow(prev: StoryScrollProps, scroller: HTMLElement): void {
    const { story, sending, opensAtEnd } = this.props;
    const place = this.#place, hidden = scroller.clientHeight === 0;
    const toEnd = () => { scrollBy(scroller, lastTop(scroller) - scroller.scrollTop); };
    if (sending.some((id) => !prev.sending.includes(id))) { toEnd(); return; }
    if (!prev.story) { if (story && opensAtEnd) toEnd(); return; }
    const nearEnd = !hidden && !!place && place.height - place.scrollTop - place.room < NEAR_END;
    const known = new Set(prev.story.items.map((item) => item.key));
    if (nearEnd && story?.items.some((item) => !known.has(item.key))) { toEnd(); return; }
    if (place && !hidden) this.#putBack(scroller, place);
  }
  override render(): ReactNode { return this.props.children; }
}
