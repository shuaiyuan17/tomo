import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowUp, ChevronDown, ChevronRight, FileText, ListChecks, RotateCcw } from "lucide-react";
import type { WebSubsession, WebSubsessionDetail } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { RAIL_SCROLL, useScrollbarInPadding } from "./rail-scroll.js";
import { StatusMark, subsessionMark } from "./status-mark.js";
import { StoryScroll } from "./story-scroll.js";
import { isWorkingState, subsessionState } from "./subsessions.js";
import { Ask, Brief, Checkpoint, EarlierReport, Entry, PastSteps, PlanCard, ReportCard, RunsOn, Section, Updates, When, numbered } from "./task-story-view.js";
import { livePlan, nowOf, reportKey, reportsOf, storyEnded, talkLines, type Marker, type Now, type Plan, type StoryReport } from "./task-story.js";
import { useTranslation } from "./i18n/index.js";

/**
 * An opened task's page under its header, in two parts (task-story.ts): what the task is now, and what
 * was said. In a rail they are two tabs; from SPLIT_WIDE on, two columns side by side with no tabs.
 * Each part scrolls by itself and keeps its place while the other is shown.
 */

type Tab = "status" | "talk";
const PARTS = ["status", "talk"] as const;
/** Where a part is asked to stand: at its top, at its end, or on one of its reports (by key). */
type Where = "top" | "end" | { report: string };
/** From this width (px) both parts are shown, side by side. */
const SPLIT_WIDE = 620;
const NOTHING = { items: [] } as const;
const scrollTo = (el: HTMLElement, top: number) => { if (Math.abs(el.scrollTop - top) >= 1) el.scrollTop = top; };
/** A report with this little above it (what it asks, the other reports' numbers) is shown with that: from the top. */
const NEAR_TOP = 120;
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
  const report = where === "top" ? undefined : [...part.querySelectorAll<HTMLElement>("[data-report]")].find((each) => each.dataset.report === where.report);
  const top = report ? part.scrollTop + report.getBoundingClientRect().top - part.getBoundingClientRect().top - 4 : 0;
  scrollTo(part, top < NEAR_TOP ? 0 : top);
  return report?.querySelector<HTMLElement>("[tabindex='-1']") ?? report?.querySelector("button") ?? part;
}

/**
 * What the task is now, top to bottom by what its reader wants first. Ended: what it asks of the owner
 * and its report (the latest; earlier ones a press away, in place). At work: its plan, then its reports
 * each in a line. Under either: what it decided, the steps behind it in one line, its brief.
 */
function StatusBody({ id, task, detail, plan, asks, running, button, reports, shown, fresh, onShow }: { id: string; task: WebSubsession; detail: WebSubsessionDetail; /** None while a report it would take the place of is being read. */ plan: Plan | undefined; asks: string | undefined; running: boolean; button: ReactNode;
  reports: readonly StoryReport[]; /** The report shown whole: under a plan, the opened one of their lines. */ shown: StoryReport | undefined; /** One that came while another was being read (its key). */ fresh: string | undefined; onShow: (report: StoryReport) => void }) {
  const { t } = useTranslation("tasks");
  /** What was asked stays, greyed, once it is answered: its reader's place does not jump. */
  const [asked, setAsked] = useState<{ text: string; of: string | undefined }>();
  const latest = reports[0] ? reportKey(reports[0]) : undefined;
  if (asks !== undefined && (asked?.text !== asks || asked.of !== latest)) setAsked({ text: asks, of: latest });
  const ask = asks !== undefined ? asks : asked && asked.of === latest && storyEnded(detail) ? asked.text : undefined;
  return <div data-status-parts className="flex flex-col gap-4">
    {ask !== undefined ? <Ask text={ask} asks={asks !== undefined} button={button} /> : null}
    {plan ? <PlanCard plan={plan} running={running} /> : null}
    {!plan && shown ? <section aria-label={t("subsession.split.reports")} data-testid="subsession-report" data-round={shown.round} data-report={reportKey(shown)}>
      {reports.length > 1 ? <div className="mb-1.5 flex flex-wrap items-center gap-1" role="group" aria-label={t("subsession.split.reports")}>
        {reports.map((each) => <button key={reportKey(each)} type="button" data-report-pill={each.round ?? ""} aria-pressed={each === shown} onClick={() => onShow(each)}
          className={cn("flex h-6 cursor-pointer items-center gap-1 rounded-[8px] px-2 text-[11.5px] tabular-nums transition-colors", each === shown ? "bg-foreground/[0.08] font-medium text-foreground" : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground")}>
          {numbered(each)}{fresh === reportKey(each) && each !== shown ? <><span aria-hidden="true" className="size-1.5 rounded-full bg-warn" /><span className="sr-only">{t("subsession.newReport")}</span></> : null}</button>)}
      </div> : null}
      <ReportCard id={id} report={shown} title={numbered(shown)} /></section> : null}
    <Updates updates={detail.updates} compactions={detail.compactions} />
    {plan && reports.length > 0 ? <Section title={t("subsession.split.reports")} testId="subsession-reports"><div className="flex flex-col gap-1">{reports.map((each) => <div key={reportKey(each)} data-report={reportKey(each)}><EarlierReport id={id} report={each} open={each === shown} onToggle={() => onShow(each)} plain /></div>)}</div></Section> : null}
    <PastSteps detail={detail} />
    <Brief detail={detail} />
    <Checkpoint detail={detail} />
    <RunsOn task={task} detail={detail} />
  </div>;
}

const NOW_LINE = "flex w-full cursor-pointer items-start gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] leading-[19.5px] transition-colors focus-visible:outline-offset-[-2px]";

/**
 * The task in one line, over the page's parts: the question it waits on its owner for (over either part,
 * since a question not seen keeps the task waiting); over the conversation, else what its report asks, else
 * the step it is on, else its report's first line. The step's line opens the whole plan under it, over the
 * conversation (nothing is pushed down), and closes on a second press, a press elsewhere or Escape. It
 * never opens by itself. The others lead to where the thing is: the question at the conversation's end,
 * the ask and the report in the first part.
 */
function NowLine({ task, now, plan, running, onGo }: { task: WebSubsession; now: Now; plan: Plan | undefined; running: boolean; onGo: (now: Now) => void }) {
  const { t } = useTranslation("tasks");
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const state = subsessionState(task);
  const opens = now.kind === "step" && !!plan;
  const shown = open && opens;
  const asks = now.kind === "ask" || now.kind === "question";
  useEffect(() => {
    if (!shown) return;
    const away = (event: Event) => { if (event.target instanceof Node && !box.current?.contains(event.target)) setOpen(false); };
    const key = (event: KeyboardEvent) => { if (event.key !== "Escape") return; setOpen(false); box.current?.querySelector("button")?.focus(); };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", away, true); document.removeEventListener("keydown", key); };
  }, [shown]);
  return <div ref={box} className="relative mb-2 px-2.5" data-testid="subsession-now" data-now={now.kind}>
    <button type="button" data-press="row" {...(opens ? { "aria-expanded": shown } : {})} onClick={() => { if (opens) setOpen((v) => !v); else onGo(now); }}
      className={cn(NOW_LINE, asks ? "bg-warn/[0.1] hover:bg-warn/[0.14]" : "bg-card/70 hover:bg-foreground/[0.05]")}>
      <StatusMark status={subsessionMark(state)} {...(task.progress && isWorkingState(state) ? { progress: task.progress } : {})} />
      <span className="min-w-0 flex-1 truncate">
        {now.kind === "step" ? <span className="mr-1.5 tabular-nums text-muted-foreground">{t("subsession.split.stepOf", { at: now.at, total: now.total })}</span>
          : now.kind === "report" ? <span className="mr-1.5 text-muted-foreground">{numbered(now.report)}</span> : null}
        <span className="text-foreground/90">{now.text}</span></span>
      {opens ? <ChevronDown aria-hidden="true" className={cn("mt-[3px] size-3.5 shrink-0 text-muted-foreground transition-transform duration-200", !shown && "-rotate-90")} />
        : <ChevronRight aria-hidden="true" className="mt-[3px] size-3.5 shrink-0 text-muted-foreground" />}
    </button>
    {shown && plan ? <div data-testid="subsession-now-plan" className={cn("motion-fade absolute inset-x-2.5 top-full z-10 mt-1 max-h-[min(22rem,50vh)] overflow-y-auto rounded-xl bg-popover p-1 shadow-(--shadow-float)", RAIL_SCROLL)}>
      <PlanCard plan={plan} running={running} /></div> : null}
  </div>;
}

/**
 * Where a report was made, the plan changed or the task was reopened, in the conversation: one small line
 * that leads to it. One line always: a long reason fades out at its end, and so does a date (another
 * year's) too long for its share of the line.
 */
function MarkerLine({ marker, onOpen }: { marker: Marker; onOpen: (marker: Marker) => void }) {
  const { t } = useTranslation("tasks");
  const Icon = marker.kind === "report" ? FileText : marker.kind === "plan" ? ListChecks : RotateCcw;
  const at = marker.kind === "report" ? marker.report.at : marker.at;
  return <button type="button" data-marker={marker.kind} {...(marker.kind === "report" && marker.report.round !== undefined ? { "data-round": marker.report.round } : {})} onClick={() => onOpen(marker)}
    className="mx-auto flex max-w-full cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11.5px] leading-[19.5px] text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground">
    <Icon aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.9} />
    <span className="shrink-0 font-medium">{marker.kind === "report" ? numbered(marker.report) : marker.kind === "plan" ? t("subsession.split.planChanged") : t("subsession.updates.milestone.reopened")}</span>
    {marker.kind === "plan" && marker.reason ? <span className="fade-end min-w-0">{marker.reason}</span> : null}
    {at !== undefined ? <When at={at} className="fade-end max-w-[45%]" /> : null}<ChevronRight aria-hidden="true" className="size-3 shrink-0 opacity-60" /></button>;
}

/** What came while a report was being read (a newer report, or a plan as the task went back to work), offered over what is read. */
function Offer({ label, onTake }: { label: string | undefined; onTake: () => void }) {
  if (label === undefined) return null;
  return <Button size="sm" data-testid="subsession-offer" onClick={onTake} className="motion-fade absolute bottom-2 left-1/2 h-8 -translate-x-1/2 gap-1 rounded-full px-3 text-[12.5px] shadow-(--shadow-float)">
    <ArrowUp className="size-3.5" aria-hidden="true" />{label}</Button>;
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

/**
 * Which report is shown whole, and whether the reports or the plan have the top of the first part. With
 * no plan: the latest, unless its reader chose another. Under a plan each is a line, and the one chosen is
 * open. A report is never taken from under its reader (`seen`: the first part is in sight): a newer one
 * is offered beside the one being read (`fresh`), and a plan that comes as the task goes back to work
 * waits (`held`) until it is taken or the part is left. What comes while the part is out of sight is
 * shown there, and said on its tab (`unseen`).
 */
interface Reports { detail: WebSubsessionDetail | undefined; latest: string | undefined; plan: boolean; chosen: string | undefined; fresh: string | undefined; unseen: boolean; held: boolean }
const NO_REPORTS: Reports = { detail: undefined, latest: undefined, plan: false, chosen: undefined, fresh: undefined, unseen: false, held: false };
/** What a new reading changes, by what its reader had before them when it came. */
function reread(old: Reports, detail: WebSubsessionDetail, latest: string | undefined, plan: boolean, seen: boolean): Reports {
  const reading = seen && !!old.detail && ((old.latest !== undefined && (!old.plan || old.held)) || old.chosen !== undefined);
  const held = plan && seen && (old.held || (!old.plan && reading));
  if (!old.detail || latest === undefined || latest === old.latest) return { ...old, detail, latest, plan, held };
  return reading && old.latest !== undefined ? { ...old, detail, latest, plan, held, chosen: old.chosen ?? old.latest, fresh: latest }
    : { ...old, detail, latest, plan, held, chosen: undefined, unseen: !seen };
}
function useReports(detail: WebSubsessionDetail | undefined, reports: readonly StoryReport[], plan: boolean, seen: boolean) {
  const [state, setState] = useState(NO_REPORTS);
  const latest = reports[0] ? reportKey(reports[0]) : undefined;
  const now = detail && state.detail !== detail ? reread(state, detail, latest, plan, seen) : state.held && !seen ? { ...state, held: false } : state;
  if (now !== state) setState(now);
  const { chosen, fresh } = now;
  const top = reports.length > 0 && (!plan || now.held);
  const shown = reports.find((each) => reportKey(each) === chosen) ?? (top ? reports[0] : undefined);
  const choose = (key: string | undefined, taken: string) => setState((old) => ({ ...old, chosen: key, fresh: old.fresh === taken ? undefined : old.fresh }));
  /** Shows `report`; under a plan a second press closes its line. */
  const show = (report: StoryReport) => { const key = reportKey(report); choose(top ? (key === latest ? undefined : key) : key === chosen ? undefined : key, key); };
  const open = (report: StoryReport) => { const key = reportKey(report); choose(top && key === latest ? undefined : key, key); };
  const offered = top ? reports.find((each) => reportKey(each) === fresh && each !== shown) : undefined;
  return { top, shown, fresh, offered, unseen: now.unseen, held: now.held, show, open, seen: () => setState((old) => old.unseen ? { ...old, unseen: false } : old), release: () => setState((old) => ({ ...old, held: false })) };
}

/**
 * Which part is shown, and where each stands: the one place that decides it. A part that comes into sight
 * stands where it is asked to (`go`: its top, its end, one of its reports), else where it was last seen
 * (on the same line, when its width changed meanwhile), unless what leads it (`lead`: the report shown
 * whole, or the plan) is another by then: that is read from its top;
 * the conversation, seen for the first time, at its end. A part in sight moves only when asked to. Opened
 * on what its reader wants first: a task never talked to, one that has ended or asks something, on what it
 * is now; one being talked to, on the conversation.
 */
function useParts(first: Tab | undefined, [tab, setChosen]: readonly [Tab, (tab: Tab) => void], wide: boolean, status: React.RefObject<HTMLElement | null>, talk: React.RefObject<HTMLElement | null>, /** What leads the first part. */ lead: string) {
  const state = useRef<{ at: { status?: number; talk?: number }; left: { status?: Line | "end" | undefined; talk?: Line | "end" | undefined }; asked: { status?: Where; talk?: Where }; focus?: Tab; /** What led the first part when it was last in sight. */ led?: string; inSight: { status: boolean; talk: boolean } }>({ at: {}, left: {}, asked: {}, inSight: { status: false, talk: false } });
  const [asked, setAsked] = useState(0);
  /** Shows `part`; with `where`, standing there, and with `focus` a keyboard goes with it (what was pressed is out of sight by then). */
  const go = (part: Tab, where?: Where, focus = false) => {
    if (part !== tab) {
      const leaves = (tab === "status" ? status : talk).current;
      if (leaves) state.current.left[tab] = leftAt(leaves);
      setChosen(part);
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
  const loaded = first !== undefined;
  useLayoutEffect(() => {
    if (!loaded) return;
    const { at, left, asked: wanted, inSight } = state.current;
    for (const part of PARTS) {
      const el = (part === "status" ? status : talk).current;
      const was = inSight[part];
      inSight[part] = !!el && (wide || tab === part) && el.clientHeight > 0;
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
  }, [tab, wide, loaded, asked, lead, status, talk]);
  // Tabs or columns, and which tab: a part that comes back into sight is measured again before anything is held in it.
  return { go, frame: wide ? "wide" : tab };
}

/** Where a press leads: a marker of the conversation, the line over it, and what is offered over a report being read (shown from the top when taken). */
function leads(report: ReturnType<typeof useReports>, go: (part: Tab, where?: Where, focus?: boolean) => void, says: { report: string; plan: string }) {
  const toReport = (shown: StoryReport) => { report.open(shown); go("status", { report: reportKey(shown) }, true); };
  const { offered } = report;
  return {
    openMarker: (marker: Marker) => { if (marker.kind === "report") toReport(marker.report); else go("status", "top", true); },
    onNow: (line: Now) => { if (line.kind === "question") go("talk", "end", true); else if (line.kind === "report") toReport(line.report); else go("status", "top", true); },
    offer: offered ? { label: says.report, take: () => { report.show(offered); go("status", "top", true); } }
      : report.held ? { label: says.plan, take: () => { report.release(); go("status", "top", true); } } : undefined,
  };
}

/** The tab shown: the first one until another is chosen. */
function useTab(first: Tab | undefined): readonly [Tab, (tab: Tab) => void] {
  const [chosen, setChosen] = useState<Tab>();
  if (first && !chosen) setChosen(first);
  return [chosen ?? "status", setChosen];
}
/** What leads the first part: the plan, else the report shown whole. */
const leadOf = (report: ReturnType<typeof useReports>, plan: boolean): string => plan && !report.held ? "plan" : report.shown ? reportKey(report.shown) : "";
const firstPart = (detail: WebSubsessionDetail, asks: string | undefined, sending: readonly string[]): Tab => storyEnded(detail) || asks !== undefined || (detail.conversation.length === 0 && sending.length === 0) ? "status" : "talk";

/** The two parts as tabs. On each, what waits there unseen: a report that came, a question the task asks. */
function PartTabs({ uid, tab, onTab, said, unseen, asked }: { uid: string; tab: Tab; onTab: (tab: Tab) => void; /** How much was said. */ said: number; unseen: boolean; asked: boolean }) {
  const { t } = useTranslation("tasks");
  return <Tabs value={tab} onValueChange={(value) => onTab(value as Tab)} className="mb-2 gap-0 px-2.5">
    <TabsList variant="line" className="-ml-2.5">
      <TabsTrigger {...tabProps(uid, "status")}>{t("subsession.split.status")}{unseen ? <Dot testId="subsession-unseen" says={t("subsession.newReport")} /> : null}</TabsTrigger>
      <TabsTrigger {...tabProps(uid, "talk")}>{t("subsession.split.talk")}
        {said > 0 ? <span data-testid="subsession-said" className="font-normal tabular-nums text-muted-foreground">{said}</span> : null}
        {asked ? <Dot testId="subsession-asked" says={t("subsession.split.asksYou")} /> : null}</TabsTrigger>
    </TabsList>
  </Tabs>;
}

export function SplitPage({ id, task, detail, note, asks, running, button, tail, sending, pending, children }: { id: string; task: WebSubsession; detail: WebSubsessionDetail | undefined;
  /** Said while there is nothing to show: it stands where what the task is now will. */ note: ReactNode; asks: string | undefined; running: boolean; /** The Done of what it asks. */ button: ReactNode;
  /** What ends the conversation: the messages on their way, and that the task is looking at one. */ tail: ReactNode; /** Those messages, by request id, and what they are drawn from. */ sending: readonly string[]; pending: unknown;
  /** The page's header, which stays. */ children: ReactNode }) {
  const { t } = useTranslation("tasks");
  const uid = useId();
  const [root, wide] = useWide();
  const status = useRef<HTMLDivElement | null>(null);
  const talk = useRef<HTMLDivElement | null>(null);
  const statusGutter = useScrollbarInPadding<HTMLDivElement>(), talkGutter = useScrollbarInPadding<HTMLDivElement>();
  const statusRef = useCallback((el: HTMLDivElement | null) => { status.current = el; statusGutter(el); }, [statusGutter]);
  const talkRef = useCallback((el: HTMLDivElement | null) => { talk.current = el; talkGutter(el); }, [talkGutter]);
  const lines = useMemo(() => detail ? talkLines(detail) : [], [detail]);
  const reports = useMemo(() => detail ? reportsOf(detail) : [], [detail]);
  const plan = useMemo(() => detail ? livePlan(detail) : undefined, [detail]);
  const first = detail && firstPart(detail, asks, sending);
  const shown = useTab(first);
  const [tab] = shown;
  const report = useReports(detail, reports, !!plan, wide || tab === "status");
  const parts = useParts(first, shown, wide, status, talk, leadOf(report, !!plan));
  const go = (part: Tab, where?: Where, focus = false) => { parts.go(part, where, focus); if (part === "status") report.seen(); };
  // A message sent from here is shown where it goes: at the end of the conversation.
  const [sent, setSent] = useState(sending);
  if (sent !== sending) {
    if (sending.some((each) => !sent.includes(each))) go("talk", "end");
    setSent(sending);
  }
  const now = detail ? nowOf(detail, asks) : undefined;
  const question = now?.kind === "question";
  const { openMarker, onNow, offer } = leads(report, go, { report: t("subsession.newReport"), plan: t("subsession.split.newPlan") });
  return <StoryScroll scroller={status} drawn={[task, detail, report.shown, report.top, asks]} story={NOTHING} sending={NONE} opensAtEnd={false} frame={parts.frame}>
    <StoryScroll scroller={talk} drawn={[task, detail, lines, pending]} story={{ items: lines }} sending={sending} opensAtEnd frame={parts.frame}>
      <div ref={root} className="flex min-h-0 flex-1 flex-col" data-testid="subsession-split" data-wide={wide || undefined}>
        {children}
        {detail && !wide && <PartTabs uid={uid} tab={tab} onTab={go} said={detail.conversation.length} unseen={report.unseen} asked={question && tab !== "talk"} />}
        {now && (question || (!wide && tab === "talk")) ? <NowLine task={task} now={now} plan={plan} running={running} onGo={onNow} /> : null}
        <div className="flex min-h-0 min-w-0 flex-1 gap-2">
          <div {...panelProps(uid, "status", wide, t("subsession.split.status"))} data-testid="subsession-status" className={cn("relative min-h-0 min-w-0 flex-col", wide ? "flex w-[46%] max-w-[26rem] shrink-0" : tab === "status" ? "flex flex-1" : "hidden")}>
            <div ref={statusRef} className={SCROLL} data-testid="subsession-status-scroll" tabIndex={0} aria-label={t("subsession.split.status")}>
              {/* One element from the first render on: the scroll keeper watches its size, and would be left watching a note that is gone. */}
              <div>{detail ? <StatusBody id={id} task={task} detail={detail} plan={report.held ? undefined : plan} asks={asks} running={running} button={button} reports={reports} shown={report.shown} fresh={report.fresh} onShow={report.show} />
                : <div className="px-1.5">{note}</div>}</div>
            </div>
            <Offer label={offer?.label} onTake={() => offer?.take()} />
          </div>
          <div {...panelProps(uid, "talk", wide, t("subsession.split.talk"))} data-testid="subsession-talk" className={cn("min-h-0 min-w-0 flex-1 flex-col", wide || tab === "talk" ? "flex" : "hidden")}>
            <div ref={talkRef} className={SCROLL} data-testid="subsession-scroll" tabIndex={0} aria-label={t("subsession.conversation", { id })}>
              <ol className="m-0 flex list-none flex-col gap-3 p-0">
                {detail && lines.length === 0 && sending.length === 0 ? <li className="py-6 text-center text-[12.5px] text-muted-foreground">{t("subsession.split.empty")}</li> : null}
                {lines.map((line) => <li key={line.key} data-story-item={line.key} className="flex min-w-0 flex-col">{line.kind === "entry" ? <Entry id={id} entry={line.entry} /> : <MarkerLine marker={line.marker} onOpen={openMarker} />}</li>)}
                {tail}
              </ol>
            </div>
          </div>
        </div>
      </div>
    </StoryScroll>
  </StoryScroll>;
}

/** Something there asks to be seen. */
const Dot = ({ testId, says }: { testId: string; says: string }) => <><span aria-hidden="true" data-testid={testId} className="size-1.5 rounded-full bg-warn" /><span className="sr-only">{says}</span></>;
const NONE: readonly string[] = [];
const SCROLL = cn("min-h-0 flex-1 overflow-y-auto px-2.5 pb-3 [overflow-anchor:none]", RAIL_SCROLL);
/** In a rail the two parts are tab panels; side by side, two groups with a name each. */
const panelProps = (uid: string, name: Tab, wide: boolean, label: string) => wide ? { role: "group", "aria-label": label } : { role: "tabpanel", id: `${uid}-${name}`, "aria-labelledby": `${uid}-tab-${name}` };
const tabProps = (uid: string, name: Tab) => ({ value: name, id: `${uid}-tab-${name}`, "aria-controls": `${uid}-${name}`, "data-testid": `subsession-tab-${name}`, className: "gap-1.5 data-[state=active]:font-semibold" });
