import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, ListChecks, MessageCircle, RotateCcw } from "lucide-react";
import type { WebDecision, WebSubsession, WebSubsessionDetail } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { Reveal } from "@/components/ui/collapsible";
import { RAIL_SCROLL, useScrollbarInPadding } from "./rail-scroll.js";
import { StatusMark, subsessionMark } from "./status-mark.js";
import { StoryScroll } from "./story-scroll.js";
import { asksOwner, subsessionState, subsessionStateLabel } from "./subsessions.js";
import { Ask, Entry, Foot, PlanCard, ResultMessage, Updates, When } from "./task-story-view.js";
import { needOf, planOf, storyEnded, talkLines, type Marker, type Need, type Plan } from "./task-story.js";
import { Question, type ChooseOption } from "./question.js";
import { useTranslation } from "./i18n/index.js";

/**
 * An opened task's page under its header, in two parts (task-story.ts): what the task is now, and what
 * was said. In a rail the title bar switches between the two parts.
 * From SPLIT_WIDE on, they are two columns side by side with no button.
 * Each part scrolls by itself and keeps its place while the other is shown.
 */

type Part = "status" | "talk";
const PARTS = ["status", "talk"] as const;
type Where = "top" | "end";
/** From this width (px) both parts are shown, side by side. */
const SPLIT_WIDE = 620;
const NOTHING = { items: [] } as const;
const scrollTo = (el: HTMLElement, top: number) => { if (Math.abs(el.scrollTop - top) >= 1) el.scrollTop = top; };
/** The line at the top of a part, and how far under the part's top it begins. */
interface Line { line: Element; by: number; width: number }
const LINES = "p, h1, h2, h3, h4, pre, tr, button, [data-line]";
/** How a part is found again once its width has changed while it was out of sight, when pixels mean other lines: by its end if it was there, else by the line at its top. */
function leftAt(part: HTMLElement): Line | "end" | undefined {
  if (part.clientHeight === 0 || part.scrollTop <= 0) return undefined;
  if (part.scrollHeight - part.scrollTop - part.clientHeight < 2) return "end";
  // The first line that begins in view: one cut by the top edge is another height at another width.
  const top = part.getBoundingClientRect().top;
  for (const line of part.querySelectorAll(LINES)) {
    const box = line.getBoundingClientRect();
    if (box.height > 0 && box.top >= top - 1) return { line, by: box.top - top, width: part.clientWidth };
  }
  return undefined;
}
/** Puts `part` where it is asked to stand, and says what a keyboard is to be on there. */
function place(part: HTMLElement, where: Where | Line | number): HTMLElement {
  if (typeof where === "number") { scrollTo(part, where); return part; }
  if (typeof where === "object" && "line" in where) { scrollTo(part, part.scrollTop + where.line.getBoundingClientRect().top - part.getBoundingClientRect().top - where.by); return part; }
  if (where === "end") { scrollTo(part, part.scrollHeight - part.clientHeight); return part; }
  scrollTo(part, 0);
  return part;
}

/** The question the task waits on, to be answered here. Once the task goes on it closes up: the pick is in the conversation. */
function AskedQuestion({ decision, onChoose }: { decision: WebDecision | undefined; onChoose: ChooseOption }) {
  const [last, setLast] = useState(decision);
  if (decision && decision !== last) setLast(decision);
  const box = useRef<HTMLDivElement>(null);
  // The row a keyboard was on goes with it.
  useLayoutEffect(() => {
    if (!decision && box.current?.contains(document.activeElement)) box.current.closest<HTMLElement>("[tabindex]")?.focus({ preventScroll: true });
  }, [decision]);
  if (!last) return null;
  const question = { ...last };
  // The page's own title says whose question it is.
  delete question.task;
  return <div ref={box} data-testid="subsession-question"><Reveal open={!!decision} className="pb-4"><Question key={last.id} decision={question} onChoose={onChoose} /></Reveal></div>;
}

function StatusBody({ detail, plan, asks, running, button, decision, onChoose }: { detail: WebSubsessionDetail; decision: WebDecision | undefined; onChoose: ChooseOption; plan: Plan | undefined; asks: string | undefined; running: boolean; button: ReactNode }) {
  /** What was asked stays, greyed, once it is answered: its reader's place does not jump. */
  const [asked, setAsked] = useState<{ text: string; of: string | number | undefined }>();
  const latest = detail.reportRound ?? detail.report;
  if (asks !== undefined && (asked?.text !== asks || asked.of !== latest)) setAsked({ text: asks, of: latest });
  const ask = asks !== undefined ? asks : asked && asked.of === latest && storyEnded(detail) ? asked.text : undefined;
  return <><AskedQuestion decision={decision} onChoose={onChoose} /><div data-status-parts className="flex flex-col gap-4">
    {ask !== undefined ? <Ask text={ask} asks={asks !== undefined} button={button} /> : null}
    {(plan || detail.updates?.length || detail.compactions?.length) ? <div data-testid="subsession-progress">
      {plan ? <PlanCard plan={plan} running={running} /> : null}
      <Updates updates={detail.updates} compactions={detail.compactions} />
    </div> : null}
    <Foot detail={detail} />
  </div></>;
}

/**
 * What the task needs of its owner, in one line over the page's parts: the question it waits on (over either
 * part, since a question not seen keeps the task waiting); over the conversation, else what its report asks.
 * It leads to where the thing is: the question at the conversation's end, the rest in the first part.
 */
function NeedLine({ task, need, onGo }: { task: WebSubsession; need: Need; onGo: () => void }) {
  const state = subsessionState(task);
  const asks = need.kind !== "choice" || asksOwner(state);
  return <div className="mb-2 px-2.5" data-testid="subsession-need" data-need={need.kind}>
    <button type="button" data-press="row" onClick={onGo}
      className={cn("flex w-full cursor-pointer items-start gap-2 rounded-lg px-2.5 py-1.5 text-left text-meta transition-colors focus-visible:outline-offset-[-2px]", asks ? "bg-warn/[0.1] hover:bg-warn/[0.14]" : "bg-card/70 hover:bg-hover")}>
      <StatusMark status={subsessionMark(state)} />
      <span className="min-w-0 flex-1 truncate text-foreground/90">{need.text || subsessionStateLabel(task)}</span>
      <ChevronRight aria-hidden="true" className="mt-[3px] size-3.5 shrink-0 text-muted-foreground" />
    </button>
  </div>;
}

function MarkerLine({ marker, onOpen }: { marker: Marker; onOpen: () => void }) {
  const { t } = useTranslation("tasks");
  const Icon = marker.kind === "plan" ? ListChecks : RotateCcw;
  const at = marker.at;
  return <button type="button" data-marker={marker.kind} onClick={onOpen}
    className="mx-auto flex max-w-full cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-0.5 text-meta text-muted-foreground transition-colors hover:bg-hover hover:text-foreground">
    <Icon aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.9} />
    <span className="shrink-0 font-medium">{marker.kind === "plan" ? t("subsession.split.planChanged") : t("subsession.updates.milestone.reopened")}</span>
    {marker.kind === "plan" && marker.reason ? <span className="fade-end min-w-0">{marker.reason}</span> : null}
    {at !== undefined ? <When at={at} className="fade-end max-w-[45%]" /> : null}<ChevronRight aria-hidden="true" className="size-3 shrink-0 opacity-60" /></button>;
}

/** Whether the page is wide enough for both parts. */
function useWide(): [React.RefObject<HTMLDivElement | null>, boolean] {
  const root = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setWide(el.clientWidth >= SPLIT_WIDE);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [root, wide];
}

/** Preserve each pane’s scroll position independently across toggles and resizes. */
function useParts(loaded: boolean, [shown, setShown]: readonly [Part, (part: Part) => void], wide: boolean, status: React.RefObject<HTMLElement | null>, talk: React.RefObject<HTMLElement | null>, /** What leads the first part. */ lead: string) {
  const state = useRef<{ at: { status?: number; talk?: number }; left: { status?: Line | "end" | undefined; talk?: Line | "end" | undefined }; asked: { status?: Where; talk?: Where }; focus?: Part; /** What led the first part when it was last in sight. */ led?: string; inSight: { status: boolean; talk: boolean } }>({ at: {}, left: {}, asked: {}, inSight: { status: false, talk: false } });
  const [asked, setAsked] = useState(0);
  /** Shows `part`; with `where`, standing there, and with `focus` a keyboard goes with it (what was pressed is out of sight by then). */
  const go = (part: Part, where?: Where, focus = false) => {
    if (part !== shown) {
      const leaves = (shown === "status" ? status : talk).current;
      if (leaves) state.current.left[shown] = leftAt(leaves);
      setShown(part);
    }
    if (!where) return;
    state.current.asked[part] = where;
    if (focus) state.current.focus = part;
    setAsked((n) => n + 1);
  };
  useEffect(() => {
    const off = PARTS.map((part) => {
      const el = (part === "status" ? status : talk).current;
      if (!el) return undefined;
      const scrolled = () => { if (el.clientHeight > 0) state.current.at[part] = el.scrollTop; };
      el.addEventListener("scroll", scrolled, { passive: true });
      return () => el.removeEventListener("scroll", scrolled);
    });
    return () => off.forEach((each) => each?.());
  }, [status, talk]);
  useLayoutEffect(() => {
    if (!loaded) return;
    const { at, left, asked: wanted, inSight } = state.current;
    for (const part of PARTS) {
      const el = (part === "status" ? status : talk).current;
      const was = inSight[part];
      inSight[part] = !!el && (wide || shown === part) && el.clientHeight > 0;
      if (!el || !inSight[part]) continue;
      // Left at another width: the pixels it was at are other lines now.
      const found = left[part], moved = found === "end" || (!!found && found.line.isConnected && found.width !== el.clientWidth);
      const other = part === "status" && !was && state.current.led !== lead;
      if (part === "status") state.current.led = lead;
      const where = wanted[part] ?? (was ? undefined : other ? "top" : part === "talk" && at.talk === undefined ? "end" : moved ? found : at[part]);
      delete wanted[part];
      delete left[part];
      const target = where === undefined ? undefined : place(el, where);
      at[part] = el.scrollTop;
      if (state.current.focus === part) { delete state.current.focus; (target ?? el).focus({ preventScroll: true }); }
    }
  }, [shown, wide, loaded, asked, lead, status, talk]);
  // One part or two columns, and which part: a part that comes back into sight is measured again before anything is held in it.
  return { go, frame: wide ? "wide" : shown };
}

const leadOf = (decision: WebDecision | undefined, first: string) => decision ? `question ${decision.id}` : first;

const saying = (...each: Array<[so: boolean, words: string]>) => each.flatMap(([so, words]) => so ? [words] : []);
/** Shows the conversation in place of what the task is now, and goes back. Its dot: something waits unseen in the part it leads to. */
function TalkToggle({ on, waiting, onToggle }: { on: boolean; waiting: readonly string[]; onToggle: () => void }) {
  const { t } = useTranslation("tasks");
  const Icon = on ? ListChecks : MessageCircle;
  const label = on ? t("subsession.split.status") : t("subsession.split.talk");
  return <Tip label={label} side="bottom"><Button variant="ghost" size="icon-sm" aria-pressed={on} data-testid="subsession-talk-toggle" onClick={onToggle}
    className="relative max-phone:size-10 active:bg-pressed aria-pressed:bg-pressed">
    {/* Beside the X: a circle fills more of its box, so its box is smaller and its line as thick as the X's (1.75 at 20px). */}
    <Icon className="size-4" strokeWidth={2.1875} aria-hidden="true" /><span className="sr-only">{label}{waiting.map((each) => `, ${each}`)}</span>
    {waiting.length > 0 ? <span aria-hidden="true" data-testid="subsession-waiting" className="absolute top-1.25 right-1.25 size-2 rounded-full bg-warn ring-2 ring-(--surface) max-phone:top-2.25 max-phone:right-2.25" /> : null}</Button></Tip>;
}

/** Choose once on the first detail read. Later results never interrupt a reader. */
function usePane(task: WebSubsession, detail: WebSubsessionDetail | undefined, decision: WebDecision | undefined, asks: string | undefined, wide: boolean) {
  const [selected, select] = useState<Part>();
  const shown = selected ?? (task.status === "finished" && detail?.report && !decision && !asks ? "talk" : "status");
  if (detail && !selected) select(shown);
  const result = detail?.reportRound ?? detail?.report;
  const [seen, setSeen] = useState(result);
  if ((!selected || wide || shown === "talk") && seen !== result) setSeen(result);
  const unseen = result !== undefined && result !== seen;
  return { shown, select, unseen };
}

export function SplitPage({ id, task, detail, decision, onChoose, note, asks, running, button, tail, sending, unsent, pending, children }: { id: string; task: WebSubsession; detail: WebSubsessionDetail | undefined; /** The question with options it waits on. */ decision: WebDecision | undefined; onChoose: ChooseOption;
  /** Said while there is nothing to show: it stands where what the task is now will. */ note: ReactNode; asks: string | undefined; running: boolean; /** The Done of what it asks. */ button: ReactNode;
  /** What ends the conversation: the messages on their way, and that the task is looking at one. */ tail: ReactNode; /** Those messages, by request id, and what they are drawn from. */ sending: readonly string[]; /** One of them failed: it stands in the conversation until it is sent or discarded. */ unsent: boolean; pending: unknown;
  /** The page's header, which stays, with the button that shows the conversation. */ children: (toggle: ReactNode) => ReactNode }) {
  const { t } = useTranslation("tasks");
  const [root, wide] = useWide();
  const status = useRef<HTMLDivElement | null>(null);
  const talk = useRef<HTMLDivElement | null>(null);
  const statusGutter = useScrollbarInPadding<HTMLDivElement>(), talkGutter = useScrollbarInPadding<HTMLDivElement>();
  const statusRef = useCallback((el: HTMLDivElement | null) => { status.current = el; statusGutter(el); }, [statusGutter]);
  const talkRef = useCallback((el: HTMLDivElement | null) => { talk.current = el; talkGutter(el); }, [talkGutter]);
  const lines = useMemo(() => detail ? talkLines(detail) : [], [detail]);
  const plan = useMemo(() => detail ? planOf(detail) : undefined, [detail]);
  const { shown, select, unseen } = usePane(task, detail, decision, asks, wide);
  const parts = useParts(!!detail, [shown, select], wide, status, talk, leadOf(decision, asks ?? "plan"));
  const { go } = parts;
  // A message sent from here is shown where it goes: at the end of the conversation.
  const [sent, setSent] = useState(sending);
  if (sent !== sending) {
    if (sending.some((each) => !sent.includes(each))) go("talk", "end");
    setSent(sending);
  }
  const need = detail ? needOf(detail, asks, decision) : undefined;
  const question = need?.kind === "question", talking = shown === "talk";
  const waiting = saying([question, t("subsession.split.asksYou")], [unsent, t("subsession.split.unsent")], [unseen, t("subsession.newReport")]);
  const toggle = () => go(talking ? "status" : "talk", unseen ? "end" : undefined);
  const openMarker = () => go("status", "top", true);
  return <StoryScroll scroller={status} drawn={[task, detail, asks, decision]} story={NOTHING} sending={NONE} opensAtEnd={false} frame={parts.frame}>
    <StoryScroll scroller={talk} drawn={[task, detail, lines, pending]} story={{ items: lines }} sending={sending} opensAtEnd frame={parts.frame}>
      <div ref={root} className="flex min-h-0 flex-1 flex-col" data-testid="subsession-split" data-wide={wide || undefined}>
        {children(detail && !wide ? <TalkToggle on={talking} waiting={talking ? NONE : waiting} onToggle={toggle} /> : null)}
        {need && (question || (!wide && talking)) ? <NeedLine task={task} need={need} onGo={question ? () => go("talk", "end", true) : openMarker} /> : null}
        <div className="flex min-h-0 min-w-0 flex-1 gap-2">
          <div role="group" aria-label={t("subsession.split.status")} data-testid="subsession-status" className={cn("relative min-h-0 min-w-0 flex-col", wide ? "flex w-[46%] max-w-[26rem] shrink-0" : !talking ? "flex flex-1" : "hidden")}>
            <div ref={statusRef} className={SCROLL} data-testid="subsession-status-scroll" tabIndex={0} aria-label={t("subsession.split.status")}>
              {/* One element from the first render on: the scroll keeper watches its size, and would be left watching a note that is gone. */}
              <div>{detail ? <StatusBody detail={detail} plan={plan} asks={asks} running={running} button={button} decision={decision} onChoose={onChoose} />
                : <div className="px-1.5">{note}</div>}</div>
            </div>
          </div>
          <div role="group" aria-label={t("subsession.split.talk")} data-testid="subsession-talk" className={cn("min-h-0 min-w-0 flex-1 flex-col", wide || talking ? "flex" : "hidden")}>
            <div ref={talkRef} className={SCROLL} data-testid="subsession-scroll" tabIndex={0} aria-label={t("subsession.conversation", { title: task.title })}>
              <ol className="m-0 flex list-none flex-col gap-3 p-0">
                {detail && lines.length === 0 && sending.length === 0 ? <li className="py-6 text-center text-meta text-muted-foreground">{t("subsession.split.empty")}</li> : null}
                {lines.map((line) => <li key={line.key} data-story-item={line.key} className="flex min-w-0 flex-col">{line.kind === "entry" ? <Entry entry={line.entry} /> : line.kind === "report" ? <ResultMessage id={id} report={line.report} /> : <MarkerLine marker={line.marker} onOpen={openMarker} />}</li>)}
                {tail}
              </ol>
            </div>
          </div>
        </div>
      </div>
    </StoryScroll>
  </StoryScroll>;
}

const NONE: readonly string[] = [];
const SCROLL = cn("min-h-0 flex-1 overflow-y-auto px-2.5 pb-3 [overflow-anchor:none]", RAIL_SCROLL);
