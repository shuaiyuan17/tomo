import { Component, type ReactNode, type RefObject } from "react";
import type { TaskStory } from "./task-story.js";

/** How near its end (px) a page still follows what is said there. */
const NEAR_END = 48;
/** Marks one item of the page (its key), for the page to be brought to. */
const ITEM = "data-story-item";
/** Read as one piece: what is inside is not looked into. */
const LEAF = "p, h1, h2, h3, h4, h5, h6, pre, tr, button, [data-line]";

interface Seen { element: Element; top: number }

/**
 * What is on screen in `scroller`, top to bottom, as small a piece as a line or a paragraph: a decision
 * put in above a paragraph inside an opened section moves it as much as a new row outside does.
 * Those that start on screen come first; one cut by the top edge may grow above it.
 */
function onScreen(scroller: HTMLElement, limit = 12): Seen[] {
  const { top, bottom } = scroller.getBoundingClientRect();
  const whole: Seen[] = [], cut: Seen[] = [];
  const visit = (parent: Element) => {
    for (const element of parent.children) {
      if (whole.length >= limit) return;
      const box = element.getBoundingClientRect();
      if (box.height === 0 || box.bottom <= top + 1) continue;
      if (box.top >= bottom) return;
      if (element.childElementCount > 0 && !element.matches(LEAF)) visit(element);
      else (box.top >= top - 1 ? whole : cut).push({ element, top: box.top });
    }
  };
  visit(scroller);
  return [...whole, ...cut];
}

export interface StoryScrollProps {
  scroller: RefObject<HTMLElement | null>;
  /** What the page is drawn from: only a change of one of these can move what is read. */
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
interface Snapshot { nearEnd: boolean; seen: Seen[] }

/** Brings an item of the page to the top of its view. */
export function showItem(scroller: HTMLElement, key: string): HTMLElement | undefined {
  const item = [...scroller.querySelectorAll<HTMLElement>(`[${ITEM}]`)].find((element) => element.dataset.storyItem === key);
  if (item) scroller.scrollTop += item.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  return item;
}

/**
 * Keeps an opened task's page still under its reader. Measured around the commit that changes it
 * (nothing is measured while it is scrolled): what was at the top of the view is put back where it was,
 * the header growing above included. The end is followed only by a reader who is there, a new report
 * is shown from its start, and a message sent from here goes to its own place at the end.
 */
export class StoryScroll extends Component<StoryScrollProps> {
  override getSnapshotBeforeUpdate(prev: StoryScrollProps): Snapshot | null {
    const scroller = this.props.scroller.current;
    if (!scroller || this.props.drawn.every((value, i) => value === prev.drawn[i])) return null;
    // Under one of its own tasks the page is hidden: there is nobody at its end, and nothing to keep still.
    if (scroller.clientHeight === 0) return { nearEnd: false, seen: [] };
    return { nearEnd: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < NEAR_END, seen: onScreen(scroller) };
  }
  override componentDidUpdate(prev: StoryScrollProps, _state: unknown, snapshot: Snapshot | null): void {
    const { scroller: ref, story, sending, opensAtEnd, onReportMissed } = this.props;
    const scroller = ref.current;
    if (!snapshot || !scroller) return;
    const toEnd = () => { scroller.scrollTop = scroller.scrollHeight; };
    if (sending.some((id) => !prev.sending.includes(id))) { toEnd(); return; }
    if (!prev.story) { if (story && opensAtEnd) toEnd(); return; }
    const known = new Set(prev.story.items.map((item) => item.key));
    const came = story?.items.filter((item) => !known.has(item.key)) ?? [];
    const report = came.find((item) => item.kind === "report" && item.key === story?.latestReport);
    if (report && !snapshot.nearEnd) onReportMissed();
    if (snapshot.nearEnd && came.length > 0) {
      if (report) showItem(scroller, report.key); else toEnd();
      return;
    }
    const kept = snapshot.seen.find(({ element }) => element.isConnected && element.getBoundingClientRect().height > 0);
    if (kept) scroller.scrollTop += kept.element.getBoundingClientRect().top - kept.top;
  }
  override render(): ReactNode { return this.props.children; }
}
