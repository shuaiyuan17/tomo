import { Fragment, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Lock, MessageSquare, RefreshCw, SlidersHorizontal } from "lucide-react";
import type { WebConfigField, WebConfigView, WebContext, WebSession } from "../../src/web/protocol.js";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { SelectionPill, selectionContent } from "@/components/ui/selection-pill";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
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
import { formatWhen, studyLabel, STUDY_GROUPS, useResource, type StudyPage } from "./study-data.js";
import { formatNumber } from "./i18n/format.js";
import { i18n, useTranslation } from "./i18n/index.js";

import { card, Empty, meta, Status, StudyHeader, type Mutator } from "./study-ui.js";
import { LanguageSetting } from "./language-setting.js";
import { VoiceSetting } from "./voice-setting.js";
import { useArrival } from "./motion.js";

// i18n-dynamic: study:intro.*
// i18n-dynamic: study:group.*


const INTRO = {
  todos: "intro.todos", memory: "intro.memory", context: "intro.context", model: "intro.model",
  cost: "intro.cost", cron: "intro.cron", mcp: "intro.mcp", skills: "intro.skills", machine: "intro.machine", groups: "intro.groups", config: "intro.config",
} as const satisfies Record<StudyPage, string>;

/** The index's groups; the first is named after the agent itself. */
const GROUP = { conversation: "group.conversation", running: "group.running", setup: "group.setup" } as const;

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
  const { t } = useTranslation(["study", "common"]);
  const key = reload + local;
  const pill = useId();
  // A page's own actions are rendered into the header (HeaderActions): state, so they mount once the slot exists.
  const [actions, setActions] = useState<HTMLElement | null>(null);
  // What the page already knows about a page, said beside its name: the picked conversation's context window.
  const { contextUsed, contextMax } = session?.stats ?? {};
  const notes: Partial<Record<StudyPage, string>> = contextUsed && contextMax ? { context: formatNumber(Math.min(1, contextUsed / contextMax), { style: "percent" }) } : {};
  const heading = (group: typeof STUDY_GROUPS[number]["key"]) => group === "agent" ? agent : t(GROUP[group]);
  // The page rises in with the entrance when the Study is what the page opened on (its chunk there in the first moment).
  const intro = useIntro(true);
  // A page switched to fades in (`view-fade`); the one the Study opened on comes with the view's own fade or the entrance.
  const [arrivingPage, settlePage] = useArrival(page);
  const indexIntro = useIntro(true, INTRO_TITLE_AT, "title");
  return <main id="study" tabIndex={-1} inert={inert} className="mx-auto flex min-h-0 w-full max-w-[1160px] min-w-0 flex-1 flex-col px-10 pt-2 max-overlay:px-6 max-[800px]:px-5 max-phone:px-4 max-phone:pt-1">
    <Tabs orientation="vertical" value={page} onValueChange={(value) => onPage(value as StudyPage)} className="min-h-0 flex-1 flex-row gap-10">
      {/* The index: every page by name, in groups. Below the width that pins the Tasks rail it is the title's menu instead. */}
      <TabsList variant="index" aria-label={t("sections")} {...indexIntro}
        className={cn("isolate w-[176px] shrink-0 max-h-full gap-[18px] self-start overflow-y-auto pt-[9px] pb-10 [scrollbar-width:none] max-overlay:hidden", indexIntro.className)}>
        {STUDY_GROUPS.map((group) => <div key={group.key} role="presentation" className="flex flex-col gap-px">
          <p className="m-0 mb-[3px] truncate px-2.5 text-[12px] leading-[18px] font-medium text-muted-foreground">{heading(group.key)}</p>
          {group.pages.map((value) => <Tip key={value} label={t(INTRO[value], { agent })} side="right">
            <span className="flex">
              <TabsTrigger value={value} data-press="row" className="pointer-coarse:h-9">
                {value === page && <SelectionPill layoutId={pill} selected={value} radius={9} className="bg-foreground/[0.08]" />}
                <span className={cn(selectionContent, "truncate")}>{studyLabel(value)}</span>
                {notes[value] && <span className={cn(selectionContent, "ml-auto pl-2 text-[12px] font-normal text-muted-foreground tabular-nums")}>{notes[value]}</span>}
              </TabsTrigger>
            </span>
          </Tip>)}
        </div>)}
      </TabsList>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* The page's name, its own actions, and Refresh. The name is the page menu where the index is not shown. */}
        <div data-study-header="" className="flex h-9 shrink-0 items-center gap-1 pr-1 pl-3 max-overlay:pl-1">
          <h1 className="m-0 min-w-0 truncate text-[15px] leading-9 font-semibold max-overlay:sr-only">{studyLabel(page)}</h1>
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button type="button" data-press="control" data-study-pages="" aria-label={t("choosePage", { page: studyLabel(page) })}
                className="flex h-9 min-w-0 items-center gap-1 rounded-lg px-2 text-[15px] font-semibold outline-none transition-[background-color,scale] hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring/60 data-[state=open]:bg-foreground/[0.06] min-overlay:hidden max-phone:h-10 max-phone:text-[16px]">
                <span className="truncate">{studyLabel(page)}</span><ChevronDown className="size-4 shrink-0 text-muted-foreground" strokeWidth={2} aria-hidden="true" /></button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-56 rounded-xl p-1">
              {STUDY_GROUPS.map((group, index) => <Fragment key={group.key}>
                {index > 0 && <DropdownMenuSeparator />}
                <DropdownMenuLabel className="px-2 py-1.5 text-[12px] font-medium text-muted-foreground">{heading(group.key)}</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={page} onValueChange={(value) => onPage(value as StudyPage)}>
                  {group.pages.map((value) => <DropdownMenuRadioItem key={value} value={value} data-study-page={value} className="rounded-lg py-1.5 text-[13px] max-phone:py-2 max-phone:text-[14px]">
                    {studyLabel(value)}{notes[value] && <span className="ml-auto pl-3 text-[12px] text-muted-foreground tabular-nums">{notes[value]}</span>}</DropdownMenuRadioItem>)}
                </DropdownMenuRadioGroup>
              </Fragment>)}
            </DropdownMenuContent>
          </DropdownMenu>
          <div ref={setActions} className="ml-auto flex min-w-0 items-center gap-1" />
          <Tip label={t("refresh")} side="bottom">
            <Button variant="ghost" size="icon" className="size-8 shrink-0 rounded-lg text-muted-foreground max-phone:size-9 pointer-coarse:size-9 hover:bg-foreground/[0.07] hover:text-foreground [&_svg:not([class*='size-'])]:size-4" aria-label={t("refresh")} onClick={triggerRefresh}><RefreshCw strokeWidth={1.75} className={cn(refreshing && "animate-spin")} onAnimationIteration={() => { if (spinAgain.current) spinAgain.current = false; else setRefreshing(false); }} /></Button>
          </Tip>
        </div>
        <div className="relative flex min-h-0 flex-1 flex-col">
          <div ref={panelRef} {...intro} className={cn("@container/study min-h-0 flex-1 overflow-y-auto pt-2 pb-12 [scrollbar-color:var(--scrollbar)_transparent] [scrollbar-width:thin]", intro.className)} role="tabpanel" aria-label={studyLabel(page)}>
            <StudyHeader.Provider value={actions}>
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
            </StudyHeader.Provider>
          </div>
          <div aria-hidden="true" className="pointer-events-none absolute top-0 right-2 left-0 h-3 bg-linear-to-t from-transparent to-background" />
        </div>
      </div>
    </Tabs>
  </main>;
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
