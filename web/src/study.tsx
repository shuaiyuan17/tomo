import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Lock, MessageSquare, RefreshCw, SlidersHorizontal } from "lucide-react";
import type { WebConfigField, WebConfigView, WebContext, WebSession } from "../../src/web/protocol.js";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { m } from "motion/react";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { INTRO_TITLE_AT, useIntro } from "./intro.js";
import { useAgentName } from "./agent-name.js";
import { ContextView } from "./context-page.js";
import { CostPage } from "./cost-page.js";
import type { TodoAsk } from "./ask.js";
import { Todos } from "./study-todos.js";
import { Memory } from "./study-memory.js";
import { Cron } from "./study-cron.js";
import { ModelPage } from "./study-model.js";
import { Mcp } from "./study-mcp.js";
import { Skills } from "./study-skills.js";
import { Groups } from "./groups/groups-page.js";
import { SettingsCard } from "./study-settings.js";
import { Machine } from "./study-machine.js";
import { formatWhen, studyLabel, STUDY_PAGES, useResource, type StudyPage } from "./study-data.js";
import { i18n, useTranslation } from "./i18n/index.js";

import { card, Empty, meta, Status, type Mutator } from "./study-ui.js";
import { LanguageSetting } from "./language-setting.js";
import { VoiceSetting } from "./voice-setting.js";
import { SPRING, useArrival } from "./motion.js";

// i18n-dynamic: study:intro.*


const INTRO = {
  todos: "intro.todos", memory: "intro.memory", context: "intro.context", model: "intro.model",
  cost: "intro.cost", cron: "intro.cron", mcp: "intro.mcp", skills: "intro.skills", machine: "intro.machine", groups: "intro.groups", config: "intro.config",
} as const satisfies Record<StudyPage, string>;

export function Study({ page, onPage, session, reload, inert, mutator, focus, cronRevision = 0, onAskTodo }: { page: StudyPage; onPage: (page: StudyPage) => void; session?: WebSession; reload: number; inert?: boolean; mutator: Mutator; onAskTodo?: (ask: TodoAsk) => void;
  /** An item to scroll to and highlight (`#study/cron/<jobId>`). */ focus?: string | null; cronRevision?: number }) {
  const [local, setLocal] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  // Before the new page paints: it opens at its top, never for a frame at the old page's scroll.
  useLayoutEffect(() => { if (panelRef.current) panelRef.current.scrollTop = 0; }, [page]);
  // The icon turns once and stops where it started (at the end of a turn, not halfway: plan-usage.tsx does the same).
  // A click during a turn asks for one more.
  const spinAgain = useRef(false);
  const triggerRefresh = () => {
    setLocal((v) => v + 1);
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    if (refreshing) spinAgain.current = true;
    setRefreshing(true);
  };
  const agent = useAgentName();
  const { t, i18n: language } = useTranslation(["study", "common"]);
  const key = reload + local;
  // Dynamic horizontal scroll-edge fades for the tab strip (the underline is the active tab's own: see TabUnderline).
  const listRef = useRef<HTMLDivElement>(null);
  const [fade, setFade] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });
  const measureFade = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const maxScroll = list.scrollWidth - list.clientWidth;
    const left = list.scrollLeft > 2;
    const right = maxScroll > 2 && list.scrollLeft < maxScroll - 2;
    setFade((old) => (old.left === left && old.right === right ? old : { left, right }));
  }, []);
  useLayoutEffect(() => {
    measureFade();
    const list = listRef.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measureFade);
    observer.observe(list);
    return () => observer.disconnect();
  }, [page, language.language, measureFade]);
  // A page opened from elsewhere (a link, the palette) may sit past the strip's edge on a phone:
  // bring its tab in, sideways only, so the page itself never moves.
  useLayoutEffect(() => {
    const list = listRef.current;
    const active = list?.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
    if (!list || !active) return;
    const start = active.offsetLeft - 32, end = active.offsetLeft + active.offsetWidth + 32;
    if (start < list.scrollLeft) list.scrollLeft = Math.max(0, start);
    else if (end > list.scrollLeft + list.clientWidth) list.scrollLeft = end - list.clientWidth;
  }, [page]);
  const fadeMask = fade.left && fade.right
    ? "[mask-image:linear-gradient(to_right,transparent,black_2rem,black_calc(100%-2rem),transparent)]"
    : fade.right ? "[mask-image:linear-gradient(to_right,black_calc(100%-2rem),transparent)]"
    : fade.left ? "[mask-image:linear-gradient(to_right,transparent,black_2rem)]" : undefined;
  // The page rises in with the entrance when the Study is what the page opened on (its chunk there in the first moment).
  const intro = useIntro(true);
  // A page switched to fades in (`view-fade`); the one the Study opened on comes with the view's own fade or the entrance.
  const [arrivingPage, settlePage] = useArrival(page);
  const tabsIntro = useIntro(true, INTRO_TITLE_AT, "title");
  return <main id="study" tabIndex={-1} inert={inert} className="mx-auto flex min-h-0 w-full max-w-[1040px] min-w-0 flex-1 flex-col px-10 pt-2 max-overlay:px-6 max-[800px]:px-5 max-phone:px-4 max-phone:pt-1">
    {/* The top bar names the Study; the tabs name the page. No title block or description above them. */}
    <h1 className="sr-only">{studyLabel(page)}</h1>
    <Tabs value={page} onValueChange={(value) => onPage(value as StudyPage)} className="min-h-0 flex-1 gap-0">
      <div {...tabsIntro} className={cn("flex items-center gap-2 border-b", tabsIntro.className)}>
      <TabsList ref={listRef} variant="line" aria-label={t("sections")} onScroll={measureFade}
        className={cn("relative min-w-0 flex-1 justify-start overflow-x-auto overflow-y-hidden overscroll-x-contain touch-pan-x pb-1 [scrollbar-width:none]", fadeMask)}>
        {STUDY_PAGES.map((value) => <Tip key={value} label={t(INTRO[value], { agent })} side="bottom">
          <span className="inline-flex">
            <TabsTrigger value={value}
              className="h-8 rounded-md px-2.5 text-[13px] font-medium hover:bg-foreground/[0.06] data-[state=active]:text-foreground">
              {studyLabel(value)}{value === page && <TabUnderline />}</TabsTrigger>
          </span>
        </Tip>)}
      </TabsList>
      <Tip label={t("refresh")} side="bottom">
        <Button variant="ghost" size="icon" className="mb-1 size-8 shrink-0 rounded-lg text-muted-foreground max-phone:size-9 pointer-coarse:size-9 hover:bg-foreground/[0.07] hover:text-foreground [&_svg:not([class*='size-'])]:size-4" aria-label={t("refresh")} onClick={triggerRefresh}><RefreshCw strokeWidth={1.75} className={cn(refreshing && "animate-spin")} onAnimationIteration={() => { if (spinAgain.current) spinAgain.current = false; else setRefreshing(false); }} /></Button>
      </Tip>
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={panelRef} {...intro} className={cn("min-h-0 flex-1 overflow-y-auto pt-5 pb-10 [scrollbar-color:var(--scrollbar)_transparent] [scrollbar-width:thin]", intro.className)} role="tabpanel" aria-label={studyLabel(page)}>
          <div key={page} className={arrivingPage === page ? "view-fade" : undefined}
            onAnimationEnd={(event) => { if (event.animationName === "view-fade" && event.target === event.currentTarget) settlePage(); }}>
            {page === "todos" && <Todos reload={key} mutator={mutator} onAsk={onAskTodo} />}
            {page === "memory" && <Memory reload={key} focus={focus ?? null} mutator={mutator} />}
            {page === "context" && <Context session={session} reload={key} />}
            {page === "model" && <ModelPage session={session} reload={key} mutator={mutator} />}
            {page === "cost" && <CostPage reload={key} focus={focus ?? null} />}
            {page === "cron" && <Cron reload={key + cronRevision} mutator={mutator} focus={focus ?? null} />}
            {page === "mcp" && <Mcp reload={key} mutator={mutator} ownerId={mutator.bootstrap?.ownerId} />}
            {page === "skills" && <Skills reload={key} />}
            {page === "machine" && <Machine reload={key} />}
            {page === "groups" && <Groups reload={key} mutator={mutator} focus={focus ?? null} />}
            {page === "config" && <Config reload={key} mutator={mutator} />}
          </div>
        </div>
        <div aria-hidden="true" className="pointer-events-none absolute top-0 right-2 left-0 h-4 bg-linear-to-t from-transparent to-background" />
      </div>
    </Tabs>
  </main>;
}

/**
 * The active tab's underline. One shared element (`layoutId`): on a change of
 * tab it springs from the old tab to the new one, across the strip, and a
 * click mid-way turns it from where it is. Its border radius is in `style`, so
 * Motion keeps the rounded ends round while the glide scales it.
 */
function TabUnderline() {
  return <m.span layoutId="study-tab-underline" aria-hidden="true" data-slot="tabs-indicator" transition={SPRING.glide} style={{ borderRadius: 2 }}
    className="pointer-events-none absolute inset-x-1.5 -bottom-1 h-[2px] bg-primary" />;
}

function Context({ session, reload }: { session?: WebSession; reload: number }) {
  const { t } = useTranslation(["study", "common"]);
  const [resource] = useResource<WebContext>(session ? `/sessions/${session.id}/context` : null, reload);
  if (!session) return <Empty icon={<MessageSquare strokeWidth={1.75} />}>{t("chooseConversation")}</Empty>;
  return <Status resource={resource}>{resource.state === "ready" && <ContextView value={resource.value} title={session.title} />}</Status>;
}

function formatValue(field: WebConfigField): ReactNode {
  const t = i18n.getFixedT(null, "study");
  if (field.secret) return <span className="flex items-center gap-1.5 text-muted-foreground"><Lock className="size-3" />
    {!field.set ? t("config.notSet") : field.length !== undefined ? <><span aria-hidden="true" className="font-mono tracking-widest">•••</span><span className="sr-only">{t("config.hidden")}</span><span className="font-mono text-[11px]">{t("config.chars", { count: field.length })}</span></> : t("config.set")}</span>;
  const value = field.value;
  if (value === undefined || value === null || value === "") return <span className="text-muted-foreground">—</span>;
  if (Array.isArray(value)) return value.length ? <span className="font-mono text-xs [overflow-wrap:anywhere]">{value.map(String).join(", ")}</span> : <span className="text-muted-foreground">{t("config.empty")}</span>;
  if (typeof value === "boolean") return <Badge variant={value ? "secondary" : "outline"} className="rounded-md font-mono text-[11px] font-normal">{String(value)}</Badge>;
  if (typeof value === "object") return <span className="text-muted-foreground">{t("config.empty")}</span>;
  return <span className="font-mono text-xs [overflow-wrap:anywhere]">{String(value)}</span>;
}

function Config({ reload, mutator }: { reload: number; mutator: Mutator }) {
  const { t } = useTranslation(["study", "common"]);
  const [resource] = useResource<WebConfigView>("/config", reload);
  const value = resource.state === "ready" ? resource.value : undefined;
  const groups = useMemo(() => {
    const map = new Map<string, WebConfigField[]>();
    for (const field of value?.fields ?? []) {
      const [top, ...below] = field.path;
      const group = top !== undefined && below.length ? top : "general";
      let bucket = map.get(group);
      if (!bucket) { bucket = []; map.set(group, bucket); }
      bucket.push(field);
    }
    return [...map].sort(([a], [b]) => a === "general" ? -1 : b === "general" ? 1 : a.localeCompare(b));
  }, [value]);
  return <>
    <LanguageSetting />
    <VoiceSetting reload={reload} mutator={mutator} />
    <SettingsCard reload={reload} mutator={mutator} />
    <Status resource={resource} empty={value?.missing ? <Empty icon={<SlidersHorizontal strokeWidth={1.75} />}>{t("config.missing")}</Empty> : undefined}>
    {value && <>
      <p className={cn(meta, "mt-0 mb-4")}>{t("config.note", { when: formatWhen(value.modifiedAt) })}</p>
      <div className="space-y-3">{groups.map(([group, fields], index) => <Collapsible key={group} defaultOpen={index < 3} className={cn(card, "overflow-hidden")}>
        <CollapsibleTrigger data-press="row" className="group flex w-full cursor-pointer items-center gap-2 px-5 py-3.5 text-left transition-colors hover:bg-foreground/[0.04]">
          <ChevronRight className="size-3.5 text-muted-foreground transition-transform group-data-[state=open]:rotate-90" />
          <span className="text-[14px] font-medium">{group === "general" ? t("config.general") : group}</span><span className={cn(meta, "ml-auto")}>{fields.length}</span></CollapsibleTrigger>
        <CollapsibleContent><dl className="m-0 divide-y border-t px-5">{fields.map((field) =>
          <div key={field.path.join(".")} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-4 py-2.5 text-[13px] max-phone:grid-cols-1 max-phone:gap-1">
            <dt className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{(group === "general" ? field.path : field.path.slice(1)).join(".")}</dt>
            <dd className="m-0 min-w-0">{formatValue(field)}</dd></div>)}</dl></CollapsibleContent>
      </Collapsible>)}</div>
      {value.truncated && <p className={cn(meta, "mt-3")}>{t("config.truncated")}</p>}
    </>}
  </Status></>;
}
