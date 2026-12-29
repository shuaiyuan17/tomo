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
/** From this width (px) both parts are shown, side by side. */
const SPLIT_WIDE = 620;
const NOTHING = { items: [] } as const;
const scrollTo = (el: HTMLElement | null, top: number) => { if (el && Math.abs(el.scrollTop - top) >= 1) el.scrollTop = top; };

/**
 * What the task is now, top to bottom by what its reader wants first. Ended: what it asks of the owner
 * and its report (the latest; earlier ones a press away, in place). At work: its plan, then its reports
 * each in a line. Under either: what it decided, the steps behind it in one line, its brief.
 */
function StatusBody({ id, task, detail, plan, asks, running, button, reports, shown, fresh, onShow }: { id: string; task: WebSubsession; detail: WebSubsessionDetail; plan: Plan | undefined; asks: string | undefined; running: boolean; button: ReactNode;
  reports: readonly StoryReport[]; /** The report shown whole. */ shown: StoryReport | undefined; /** One that came while another was being read (its key). */ fresh: string | undefined; onShow: (report: StoryReport) => void }) {
  const { t } = useTranslation("tasks");
  /** What was asked stays, greyed, once it is answered: its reader's place does not jump. */
  const [asked, setAsked] = useState<{ text: string; of: string | undefined }>();
  const latest = reports[0] ? reportKey(reports[0]) : undefined;
  if (asks !== undefined && (asked?.text !== asks || asked.of !== latest)) setAsked({ text: asks, of: latest });
  const ask = asks !== undefined ? asks : asked && asked.of === latest && storyEnded(detail) ? asked.text : undefined;
  return <div data-status-parts className="flex flex-col gap-4">
    {ask !== undefined ? <Ask text={ask} asks={asks !== undefined} button={button} /> : null}
    {plan ? <PlanCard plan={plan} running={running} /> : null}
    {!plan && shown ? <section aria-label={t("subsession.split.reports")} data-testid="subsession-report" data-round={shown.round}>
      {reports.length > 1 ? <div className="mb-1.5 flex flex-wrap items-center gap-1" role="group" aria-label={t("subsession.split.reports")}>
        {reports.map((each) => <button key={reportKey(each)} type="button" data-report-pill={each.round ?? ""} aria-pressed={each === shown} onClick={() => onShow(each)}
          className={cn("flex h-6 cursor-pointer items-center gap-1 rounded-[8px] px-2 text-[11.5px] tabular-nums transition-colors", each === shown ? "bg-foreground/[0.08] font-medium text-foreground" : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground")}>
          {numbered(each)}{fresh === reportKey(each) && each !== shown ? <><span aria-hidden="true" className="size-1.5 rounded-full bg-warn" /><span className="sr-only">{t("subsession.newReport")}</span></> : null}</button>)}
      </div> : null}
      <ReportCard id={id} report={shown} title={numbered(shown)} /></section> : null}
    <Updates updates={detail.updates} compactions={detail.compactions} />
    {plan && reports.length > 0 ? <Section title={t("subsession.split.reports")} testId="subsession-reports"><div className="flex flex-col gap-1">{reports.map((each) => <EarlierReport key={reportKey(each)} id={id} report={each} plain />)}</div></Section> : null}
    <PastSteps detail={detail} />
    <Brief detail={detail} />
    <Checkpoint detail={detail} />
    <RunsOn task={task} detail={detail} />
  </div>;
}

const NOW_LINE = "flex w-full cursor-pointer items-start gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] leading-[19.5px] transition-colors focus-visible:outline-offset-[-2px]";

/**
 * The task in one line, over the conversation: what it asks of the owner, else the step it is on, else its
 * report's first line. The step's line opens the whole plan under it, over the conversation (nothing is
 * pushed down), and closes on a second press, a press elsewhere or Escape. It never opens by itself. The
 * other two lead to the first part, where the ask's button and the report are.
 */
function NowLine({ task, now, plan, running, onStatus }: { task: WebSubsession; now: Now; plan: Plan | undefined; running: boolean; onStatus: () => void }) {
  const { t } = useTranslation("tasks");
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const state = subsessionState(task);
  const opens = now.kind === "step" && !!plan;
  const shown = open && opens;
  useEffect(() => {
    if (!shown) return;
    const away = (event: Event) => { if (event.target instanceof Node && !box.current?.contains(event.target)) setOpen(false); };
    const key = (event: KeyboardEvent) => { if (event.key !== "Escape") return; setOpen(false); box.current?.querySelector("button")?.focus(); };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", away, true); document.removeEventListener("keydown", key); };
  }, [shown]);
  return <div ref={box} className="relative mb-2 px-2.5" data-testid="subsession-now" data-now={now.kind}>
    <button type="button" data-press="row" {...(opens ? { "aria-expanded": shown } : {})} onClick={() => { if (opens) setOpen((v) => !v); else onStatus(); }}
      className={cn(NOW_LINE, now.kind === "ask" ? "bg-warn/[0.1] hover:bg-warn/[0.14]" : "bg-card/70 hover:bg-foreground/[0.05]")}>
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

/** Where a report was made, the plan changed or the task was reopened, in the conversation: one small line that leads to it. */
function MarkerLine({ marker, onOpen }: { marker: Marker; onOpen: (marker: Marker) => void }) {
  const { t } = useTranslation("tasks");
  const Icon = marker.kind === "report" ? FileText : marker.kind === "plan" ? ListChecks : RotateCcw;
  const at = marker.kind === "report" ? marker.report.at : marker.at;
  return <button type="button" data-marker={marker.kind} {...(marker.kind === "report" && marker.report.round !== undefined ? { "data-round": marker.report.round } : {})} onClick={() => onOpen(marker)}
    className="mx-auto flex max-w-full cursor-pointer flex-wrap items-center justify-center gap-x-1.5 rounded-xl px-2.5 py-0.5 text-[11.5px] leading-[19.5px] text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground">
    <Icon aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.9} />
    <span className="shrink-0 font-medium">{marker.kind === "report" ? numbered(marker.report) : marker.kind === "plan" ? t("subsession.split.planChanged") : t("subsession.updates.milestone.reopened")}</span>
    {marker.kind === "plan" && marker.reason ? <span className="min-w-0 truncate">{marker.reason}</span> : null}
    <span className="flex min-w-0 items-center gap-1.5">{at !== undefined ? <When at={at} className="min-w-0 shrink" /> : null}<ChevronRight aria-hidden="true" className="size-3 shrink-0 opacity-60" /></span></button>;
}

/** A report that came while another was being read, offered over what is read. */
function Offer({ report, onTake }: { report: StoryReport | undefined; onTake: (report: StoryReport) => void }) {
  const { t } = useTranslation("tasks");
  if (!report) return null;
  return <Button size="sm" data-testid="subsession-new-report" onClick={() => onTake(report)} className="motion-fade absolute bottom-2 left-1/2 h-8 -translate-x-1/2 gap-1 rounded-full px-3 text-[12.5px] shadow-(--shadow-float)">
    <ArrowUp className="size-3.5" aria-hidden="true" />{t("subsession.newReport")}</Button>;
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
 * Which report is shown whole: the latest, unless its reader chose another, or was reading one as a newer
 * came. A report is never taken from under its reader: the new one is offered beside it (`fresh`). One
 * that comes while the first part is out of sight is shown there, and said on its tab (`unseen`).
 */
function useShownReport(detail: WebSubsessionDetail | undefined, reports: readonly StoryReport[], card: boolean, statusSeen: boolean) {
  const [pinned, setPinned] = useState<string>();
  const [fresh, setFresh] = useState<string>();
  const [unseen, setUnseen] = useState(false);
  const [known, setKnown] = useState<{ detail: WebSubsessionDetail; latest: string | undefined; card: boolean }>();
  const latest = reports[0] ? reportKey(reports[0]) : undefined;
  if (detail && known?.detail !== detail) {
    if (known && latest !== undefined && latest !== known.latest) {
      if (statusSeen && known.card && known.latest !== undefined) { if (pinned === undefined) setPinned(known.latest); setFresh(latest); }
      else { setPinned(undefined); setUnseen(!statusSeen); }
    }
    setKnown({ detail, latest, card });
  }
  const shown = reports.find((each) => reportKey(each) === pinned) ?? reports[0];
  const show = (report: StoryReport) => { const key = reportKey(report); setPinned(key === latest ? undefined : key); if (key === fresh) setFresh(undefined); };
  const offered = reports.find((each) => reportKey(each) === fresh && each !== shown);
  return { shown, fresh, offered, unseen, show, seen: () => setUnseen(false) };
}

/**
 * Which part is shown, and where each is scrolled to. Opened on what its reader wants first: a task never
 * talked to, one that has ended or asks something, on what it is now; one being talked to, on the
 * conversation. A part comes back where it was left; the conversation, shown for the first time, at its end.
 */
function useParts(first: Tab | undefined, wide: boolean, status: React.RefObject<HTMLElement | null>, talk: React.RefObject<HTMLElement | null>) {
  const [chosen, setChosen] = useState<Tab>();
  if (first && !chosen) setChosen(first);
  const tab = chosen ?? "status";
  const left = useRef<{ status?: number; talk?: number }>({});
  const visited = useRef(false);
  /** Brought to the top of the first part: a marker of the conversation led there. */
  const [jump, setJump] = useState(0);
  const show = (next: Tab, top = false) => {
    if (next !== tab) { left.current[tab] = (tab === "status" ? status : talk).current?.scrollTop ?? 0; setChosen(next); }
    if (top) { delete left.current.status; setJump((n) => n + 1); }
  };
  const loaded = first !== undefined;
  useLayoutEffect(() => {
    if (!loaded) return;
    if (wide || tab === "talk") {
      if (!visited.current && talk.current && talk.current.clientHeight > 0) { visited.current = true; scrollTo(talk.current, talk.current.scrollHeight - talk.current.clientHeight); }
      else if (!wide && left.current.talk !== undefined) scrollTo(talk.current, left.current.talk);
    }
    if (!wide && tab === "status" && left.current.status !== undefined) scrollTo(status.current, left.current.status);
  }, [tab, wide, loaded, status, talk]);
  useLayoutEffect(() => { if (jump > 0) scrollTo(status.current, 0); }, [jump, status]);
  return { tab, show };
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
  const parts = useParts(!detail ? undefined : storyEnded(detail) || asks !== undefined || (detail.conversation.length === 0 && sending.length === 0) ? "status" : "talk", wide, status, talk);
  const { tab } = parts;
  const report = useShownReport(detail, reports, !plan && reports.length > 0, wide || tab === "status");
  const show = (next: Tab, top = false) => { parts.show(next, top); if (next === "status") report.seen(); };
  // A message sent from here is shown where it goes: at the end of the conversation.
  const [sent, setSent] = useState(sending);
  if (sent !== sending) {
    if (sending.some((each) => !sent.includes(each))) show("talk");
    setSent(sending);
  }
  const openMarker = (marker: Marker) => { if (marker.kind === "report") report.show(marker.report); show("status", true); };
  const now = wide || !detail ? undefined : nowOf(detail, asks);
  // A report that came while another was being read is offered over it, and shown from its start when taken.
  const take = (offered: StoryReport) => { report.show(offered); scrollTo(status.current, 0); status.current?.focus({ preventScroll: true }); };
  return <StoryScroll scroller={status} drawn={[task, detail, report.shown, asks]} story={NOTHING} sending={NONE} opensAtEnd={false}>
    <StoryScroll scroller={talk} drawn={[task, detail, lines, pending]} story={{ items: lines }} sending={sending} opensAtEnd>
      <div ref={root} className="flex min-h-0 flex-1 flex-col" data-testid="subsession-split" data-wide={wide || undefined}>
        {children}
        {detail && !wide && <Tabs value={tab} onValueChange={(value) => show(value as Tab)} className="mb-2 gap-0 px-2.5">
          <TabsList variant="line" className="-ml-2.5">
            <TabsTrigger {...tabProps(uid, "status")}>{t("subsession.split.status")}{report.unseen ? <><span aria-hidden="true" data-testid="subsession-unseen" className="size-1.5 rounded-full bg-warn" /><span className="sr-only">{t("subsession.newReport")}</span></> : null}</TabsTrigger>
            <TabsTrigger {...tabProps(uid, "talk")}>{t("subsession.split.talk")}</TabsTrigger>
          </TabsList>
        </Tabs>}
        <div className="flex min-h-0 min-w-0 flex-1 gap-2">
          <div {...panelProps(uid, "status", wide, t("subsession.split.status"))} data-testid="subsession-status" className={cn("relative min-h-0 min-w-0 flex-col", wide ? "flex w-[46%] max-w-[26rem] shrink-0" : tab === "status" ? "flex flex-1" : "hidden")}>
            <div ref={statusRef} className={SCROLL} data-testid="subsession-status-scroll" tabIndex={0} aria-label={t("subsession.split.status")}>
              {/* One element from the first render on: the scroll keeper watches its size, and would be left watching a note that is gone. */}
              <div>{detail ? <StatusBody id={id} task={task} detail={detail} plan={plan} asks={asks} running={running} button={button} reports={reports} shown={report.shown} fresh={report.fresh} onShow={report.show} />
                : <div className="px-1.5">{note}</div>}</div>
            </div>
            <Offer report={report.offered} onTake={take} />
          </div>
          <div {...panelProps(uid, "talk", wide, t("subsession.split.talk"))} data-testid="subsession-talk" className={cn("min-h-0 min-w-0 flex-1 flex-col", wide || tab === "talk" ? "flex" : "hidden")}>
            {now ? <NowLine task={task} now={now} plan={plan} running={running} onStatus={() => show("status")} /> : null}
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

const NONE: readonly string[] = [];
const SCROLL = cn("min-h-0 flex-1 overflow-y-auto px-2.5 pb-3 [overflow-anchor:none]", RAIL_SCROLL);
/** In a rail the two parts are tab panels; side by side, two groups with a name each. */
const panelProps = (uid: string, name: Tab, wide: boolean, label: string) => wide ? { role: "group", "aria-label": label } : { role: "tabpanel", id: `${uid}-${name}`, "aria-labelledby": `${uid}-tab-${name}` };
const tabProps = (uid: string, name: Tab) => ({ value: name, id: `${uid}-tab-${name}`, "aria-controls": `${uid}-${name}`, "data-testid": `subsession-tab-${name}`, className: "gap-1.5 data-[state=active]:font-semibold" });
