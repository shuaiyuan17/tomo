import { useEffect, useState, type ReactNode } from "react";
import { AlertCircle, ArrowUpRight, Check, CheckSquare, ChevronRight, X } from "lucide-react";
import type { WebTodoItem, WebTodoResolution, WebTodos } from "../../src/web/protocol.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { useAgentName } from "./agent-name.js";
import { useTranslation } from "./i18n/index.js";
import { formatDate } from "./i18n/format.js";
import { LINK_PROPS } from "./links.js";
import { useResource } from "./study-data.js";
import { useWaitShown } from "./motion.js";
import { card, Empty, meta } from "./study-ui.js";
import { closedLabel, groupTodos, isDue, refTarget, reviewLabel, snoozeLabel, summarizeTodos, type TodoSummary, type WaitingOn } from "./todos.js";

/** Keys this file picks at runtime, from a literal map (tests/i18n-catalogs.test.ts). */
// i18n-dynamic: todos:recent.done
// i18n-dynamic: todos:recent.dropped

/** "Due today" turns over at midnight; re-read the clock while the page is open. */
function useNow(resource: unknown): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [resource]);
  return now;
}

/**
 * The Study's Todos page: the todo store's open items by who moves next, due
 * ones first, with how close the list is to its cap and what was recently
 * closed. Read-only: todos change through the agent's todo tools and `/todo`.
 */
export function Todos({ reload }: { reload: number }) {
  const [resource] = useResource<WebTodos>("/todos", reload);
  const agent = useAgentName();
  const { t } = useTranslation(["todos", "common", "study"]);
  const now = useNow(resource);
  const fade = useWaitShown(resource.state === "loading");
  if (resource.state === "loading") return <div className="motion-wait space-y-6" role="status">
    <span className="sr-only">{t("common:state.loading")}</span>
    <div aria-hidden="true" className={cn(card, "grid grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)] max-phone:grid-cols-2")}>
      <div className="border-r px-6 py-5 max-phone:col-span-2 max-phone:border-r-0 max-phone:border-b"><Skeleton className="h-2.5 w-16" /><Skeleton className="mt-3 h-7 w-20" /><Skeleton className="mt-3 h-1.5 w-full rounded-full" /></div>
      <div className="border-r px-6 py-5"><Skeleton className="h-2.5 w-24" /><Skeleton className="mt-3 h-7 w-10" /></div>
      <div className="px-6 py-5"><Skeleton className="h-2.5 w-24" /><Skeleton className="mt-3 h-7 w-10" /></div>
    </div>
    <div aria-hidden="true" className={cn(card, "divide-y")}>
      {[0, 1, 2].map((i) => <div key={i} className="flex items-start gap-3 px-5 py-3.5"><Skeleton className="mt-1 h-3 w-8" /><div className="flex-1 space-y-2"><Skeleton className="h-4 w-2/3" /><Skeleton className="h-3 w-1/2" /></div></div>)}
    </div>
  </div>;
  if (resource.state === "error") {
    return <Alert variant="destructive" className={cn(fade && "motion-fade")}><AlertCircle aria-hidden="true" /><AlertDescription>{resource.code === "todos_unavailable"
      ? t("error.unavailable") : resource.code === "request_limit" ? t("study:error.request_limit") : t("study:error.other")}</AlertDescription></Alert>;
  }
  const value = resource.value;
  const summary = summarizeTodos(value, now);
  const groups = groupTodos(value.items, now);
  const headings: Record<WaitingOn, string> = { owner: t("waiting.owner"), me: t("waiting.me", { agent }), external: t("waiting.external") };
  // Its own element (`key`), not the skeleton's reused: the skeleton's held-back fade must not carry over to it.
  return <div key="todos" className={cn("space-y-6", fade && "motion-fade")}>
    <Summary summary={summary} agent={agent} />
    {groups.length === 0 && <Empty icon={<CheckSquare strokeWidth={1.75} />}>{summary.hidden > 0 ? t("empty.hidden") : t("empty.none", { agent })}</Empty>}
    {groups.map((group) => <section key={group.waitingOn} aria-labelledby={`todos-${group.waitingOn}`}>
      <div className="mb-2 flex items-baseline gap-2 px-1">
        <h2 id={`todos-${group.waitingOn}`} className="eyebrow">{headings[group.waitingOn]}</h2>
        <span className={cn(meta, "tabular-nums")}>{group.items.length}</span>
        {group.due > 0 && <span className="text-[11px] font-medium tracking-[0.02em] text-warn tabular-nums">{t("groupDue", { count: group.due })}</span>}
      </div>
      <ul className={cn(card, "m-0 list-none divide-y p-0")}>
        {group.items.map((item) => <TodoRow key={item.id} item={item} now={now} maxSnoozes={value.limits.maxSnoozes} />)}
      </ul>
    </section>)}
    {summary.hidden > 0 && <p className={cn(meta, "m-0 px-1")}>{t("hidden", { count: summary.hidden })}</p>}
    {value.recent.length > 0 && <Recent recent={value.recent} more={value.moreResolved} now={now} agent={agent} />}
  </div>;
}

function Stat({ label, children, note, className }: { label: string; children: ReactNode; note?: ReactNode; className?: string }) {
  return <div className={cn("min-w-0 px-6 py-5 max-phone:px-5 max-phone:py-4", className)}>
    <p className="eyebrow">{label}</p>
    <div className="mt-1.5">{children}</div>
    {note && <p className={cn(meta, "mt-2 mb-0")}>{note}</p>}
  </div>;
}

function Summary({ summary, agent }: { summary: TodoSummary; agent: string }) {
  const { t } = useTranslation(["todos", "common", "study"]);
  const left = summary.max - summary.open;
  return <section aria-label={t("summary.label")} className={cn(card, "grid grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)] max-phone:grid-cols-2")}>
    <Stat label={t("summary.open")} className="border-r max-phone:col-span-2 max-phone:border-r-0 max-phone:border-b" note={summary.cap === "full" ? t("summary.full", { agent })
      : summary.cap === "near" ? t("summary.near", { count: left, agent }) : t("summary.left", { count: left })}>
      <p className="m-0 font-serif text-[28px] leading-tight tracking-[-0.5px] tabular-nums" data-testid="todo-open">{summary.open} <span className="text-sm text-muted-foreground">/ {summary.max}</span></p>
      <Progress value={summary.percent} aria-label={t("summary.progress", { open: summary.open, max: summary.max })}
        className={cn("mt-2.5 h-1.5", summary.cap !== "ok" && "bg-warn/20 [&>[data-slot=progress-indicator]]:bg-warn", summary.cap === "full" && "bg-destructive/20 [&>[data-slot=progress-indicator]]:bg-destructive")} />
    </Stat>
    <Stat label={t("summary.due")} className="border-r" note={summary.due ? t("summary.dueNote") : t("summary.dueNone")}>
      <p className={cn("m-0 font-serif text-[28px] leading-tight tracking-[-0.5px] tabular-nums", summary.due > 0 && "text-warn")} data-testid="todo-due">{summary.due}</p>
    </Stat>
    <Stat label={t("waiting.owner")} note={t("summary.waitingNote", { me: summary.waiting.me, agent, external: summary.waiting.external })}>
      <p className="m-0 font-serif text-[28px] leading-tight tracking-[-0.5px] tabular-nums">{summary.waiting.owner}</p>
    </Stat>
  </section>;
}

/** A `ref` or a piece of evidence: a link when it has a safe target, plain text otherwise. */
function Ref({ value }: { value: string }) {
  const target = refTarget(value);
  // A path or an id reads as code; a sentence of evidence reads as text.
  if (!target.href) return <span className={cn("[overflow-wrap:anywhere]", !/\s/.test(target.label) && "font-mono")}>{target.label}</span>;
  return <a href={target.href} {...LINK_PROPS} title={target.href}
    className="inline-flex min-w-0 items-center gap-0.5 text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary">
    <span className="[overflow-wrap:anywhere]">{target.label}</span><ArrowUpRight className="size-3 shrink-0" strokeWidth={1.75} aria-hidden="true" /></a>;
}

/** Meta fragments on one wrapping line, separated by middle dots. */
function MetaLine({ children }: { children: ReactNode[] }) {
  const parts = children.filter(Boolean);
  if (!parts.length) return null;
  return <p className={cn(meta, "mt-1.5 mb-0 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5")}>
    {parts.map((part, i) => <span key={i} className="inline-flex min-w-0 items-baseline gap-x-1.5">{i > 0 && <span aria-hidden="true">·</span>}{part}</span>)}</p>;
}

function TodoRow({ item, now, maxSnoozes }: { item: WebTodoItem; now: number; maxSnoozes: number }) {
  const { t } = useTranslation(["todos", "common", "study"]);
  const due = isDue(item, now);
  const snooze = snoozeLabel(item.snoozes, maxSnoozes);
  const review = new Date(item.reviewAt);
  return <li data-todo={item.id} data-due={due || undefined}
    className="grid grid-cols-[40px_minmax(0,1fr)_auto] items-baseline gap-x-3 px-5 py-3.5 max-phone:grid-cols-[40px_minmax(0,1fr)] max-phone:px-4">
    <span className="font-mono text-[11px] text-muted-foreground tabular-nums">{item.id}</span>
    <div className="min-w-0">
      <p className="m-0 text-sm leading-snug font-medium [overflow-wrap:anywhere]">{item.title}</p>
      {item.next !== item.title && <p className="mt-1 mb-0 text-[13px] leading-snug text-muted-foreground [overflow-wrap:anywhere]">
        <span className="mr-1.5 text-[10.5px] font-medium tracking-[0.08em] uppercase">{t("next")}</span><span className="text-foreground/85">{item.next}</span></p>}
      <MetaLine>
        {item.ref && <Ref value={item.ref} />}
        {snooze && <span className={cn(snooze.last && "text-warn")}>{snooze.last ? t("snoozeLast", { snooze: snooze.text }) : snooze.text}{item.snoozeReason ? t("snoozeReason", { reason: item.snoozeReason }) : ""}</span>}
        {item.group && <span>{t("inGroup", { group: item.group })}</span>}
        {item.source === "owner" && <span>{t("addedByYou")}</span>}
      </MetaLine>
    </div>
    <time dateTime={review.toISOString()} title={formatDate(review, { dateStyle: "medium", timeStyle: "short" })} className="max-phone:col-start-2 max-phone:mt-1.5 max-phone:justify-self-start">
      {due ? <Badge variant="outline" className="rounded-md border-warn/40 bg-warn/10 text-[11px] font-medium text-warn">{reviewLabel(item.reviewAt, now)}</Badge>
        : <span className={cn(meta, "whitespace-nowrap")}>{reviewLabel(item.reviewAt, now)}</span>}
    </time>
  </li>;
}

function Recent({ recent, more, now, agent }: { recent: WebTodoResolution[]; more: boolean; now: number; agent: string }) {
  const { t } = useTranslation(["todos", "common", "study"]);
  return <Collapsible asChild><section className={card} aria-label={t("recent.heading")}>
    <CollapsibleTrigger data-press="row" className="group flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-5 py-3.5 text-left hover:bg-foreground/[0.04] max-phone:px-4">
      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90" />
      <span className="eyebrow">{t("recent.heading")}</span>
      <span className={cn(meta, "ml-auto tabular-nums")}>{more ? t("recent.latest", { count: recent.length }) : recent.length}</span>
    </CollapsibleTrigger>
    <CollapsibleContent>
      <ul className="m-0 list-none divide-y border-t p-0">{recent.map((item) => {
        const done = item.resolution === "done";
        const at = new Date(item.resolvedAt);
        return <li key={item.id} data-todo={item.id} className="grid grid-cols-[40px_minmax(0,1fr)_auto] items-baseline gap-x-3 px-5 py-3 max-phone:grid-cols-[40px_minmax(0,1fr)] max-phone:px-4">
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">{item.id}</span>
          <div className="min-w-0">
            <p className={cn("m-0 text-[13px] leading-snug [overflow-wrap:anywhere]", !done && "text-muted-foreground line-through decoration-muted-foreground/50")}>{item.title}</p>
            <MetaLine>
              {item.reason && <span className="[overflow-wrap:anywhere]">{item.reason}</span>}
              {item.evidence && <Ref value={item.evidence} />}
              {item.group && <span>{t("inGroup", { group: item.group })}</span>}
            </MetaLine>
          </div>
          <time dateTime={at.toISOString()} title={formatDate(at, { dateStyle: "medium", timeStyle: "short" })} className={cn(meta, "inline-flex items-center gap-1 whitespace-nowrap max-phone:col-start-2 max-phone:mt-1")}>
            {done ? <Check className="size-3 translate-y-px text-primary" strokeWidth={2} aria-hidden="true" /> : <X className="size-3 translate-y-px" strokeWidth={2} aria-hidden="true" />}
            {t(done ? "recent.done" : "recent.dropped", { when: closedLabel(item.resolvedAt, now), who: item.resolvedBy === "owner" ? t("recent.you") : agent })}
          </time>
        </li>;
      })}</ul>
    </CollapsibleContent>
  </section></Collapsible>;
}
