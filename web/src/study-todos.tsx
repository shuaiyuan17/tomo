import { useCallback, useEffect, useState, type ReactNode } from "react";
import { AlertCircle, ArrowUpRight, Check, CheckSquare, ChevronRight, CornerDownRight, Ellipsis, MessageCircleQuestion, Minus, Trash2 } from "lucide-react";
import type { WebTodoItem, WebTodoResolution, WebTodos } from "../../src/web/protocol.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useAgentName } from "./agent-name.js";
import { ApiError, mutate } from "./api.js";
import type { TodoAsk } from "./ask.js";
import { useTranslation } from "./i18n/index.js";
import { formatDate } from "./i18n/format.js";
import { LINK_PROPS } from "./links.js";
import { useLongPress } from "./long-press.js";
import { useResource } from "./study-data.js";
import { listMotion, measureExit, useAppeared, useExiting, useWaitShown } from "./motion.js";
import { Empty, gutter, iconButton, meta, row, SectionHeading, type Mutator } from "./study-ui.js";
import { Toast, type Notice, type StuckNotice } from "./toast.js";
import { closedLabel, groupTodos, isDue, refTarget, reviewLabel, snoozeLabel, summarizeTodos, WAITING_ORDER, type TodoGroup, type TodoSummary, type WaitingOn } from "./todos.js";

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
 * closed. An open one can be marked done or deleted (each with an Undo), or
 * taken to the owner's conversation (`onAsk`; absent: there is none).
 */
export function Todos({ reload, mutator, onAsk }: { reload: number; mutator: Mutator; onAsk?: (ask: TodoAsk) => void }) {
  const [resource, refresh] = useResource<WebTodos>("/todos", reload);
  const agent = useAgentName();
  const { t } = useTranslation(["todos", "common", "study"]);
  const now = useNow(resource);
  const { hidden, close, toasts } = useTodoActions(resource.state === "ready" ? resource.value : undefined, mutator, refresh);
  const capabilities = mutator.bootstrap?.capabilities;
  const actions: RowActions = { ...(capabilities?.todoActions ? { close } : {}), ...(capabilities?.todoAsk && onAsk ? { ask: onAsk } : {}) };
  const fade = useWaitShown(resource.state === "loading");
  if (resource.state === "loading") return <div className="motion-wait" role="status">
    <span className="sr-only">{t("common:state.loading")}</span>
    <div aria-hidden="true" className={cn(gutter, "flex h-5 items-center")}><Skeleton className="h-3 w-52" /></div>
    <div aria-hidden="true" className="mt-6">
      {[0, 1, 2].map((i) => <div key={i} className={cn(row, "flex items-start gap-3")}><Skeleton className="mt-px size-[18px] rounded-full" /><div className="flex-1 space-y-2"><Skeleton className="h-4 w-2/3" /><Skeleton className="h-3 w-1/2" /><Skeleton className="h-3 w-24" /></div></div>)}
    </div>
  </div>;
  if (resource.state === "error") {
    return <Alert variant="destructive" className={cn("mx-3 w-auto", fade && "motion-fade")}><AlertCircle aria-hidden="true" /><AlertDescription>{resource.code === "todos_unavailable"
      ? t("error.unavailable") : resource.code === "request_limit" ? t("study:error.request_limit") : t("study:error.other")}</AlertDescription></Alert>;
  }
  const read = resource.value;
  const items = read.items.filter((item) => !hidden.has(item.id));
  const value = { ...read, items, openTotal: read.openTotal - (read.items.length - items.length) };
  const summary = summarizeTodos(value, now);
  const groups = new Map(groupTodos(items, now).map((group) => [group.waitingOn, group]));
  const headings: Record<WaitingOn, string> = { owner: t("waiting.owner"), me: t("waiting.me", { agent }), external: t("waiting.external") };
  // Its own element (`key`), not the skeleton's reused: the skeleton's held-back fade must not carry over to it.
  return <div key="todos" className={cn("space-y-[22px]", fade && "motion-fade")}>
    <Summary summary={summary} agent={agent} />
    {groups.size === 0 && <Empty icon={<CheckSquare strokeWidth={1.75} />}>{summary.hidden > 0 ? t("empty.hidden") : t("empty.none", { agent })}</Empty>}
    {WAITING_ORDER.map((waitingOn) => <Group key={waitingOn} waitingOn={waitingOn} heading={headings[waitingOn]} group={groups.get(waitingOn)} now={now} maxSnoozes={value.limits.maxSnoozes} actions={actions} />)}
    {summary.hidden > 0 && <p className={cn(meta, gutter, "m-0")}>{t("hidden", { count: summary.hidden })}</p>}
    {value.recent.length > 0 && <Recent recent={value.recent} more={value.moreResolved} now={now} agent={agent} />}
    {toasts}
  </div>;
}

const NO_ITEMS: readonly WebTodoItem[] = [];
const todoId = (item: WebTodoItem) => item.id;

/** One section: who moves next, and its items; gone once its last one has left. */
function Group({ waitingOn, heading, group, now, maxSnoozes, actions }: { waitingOn: WaitingOn; heading: string; group: TodoGroup | undefined; now: number; maxSnoozes: number; actions: RowActions }) {
  const { t } = useTranslation("todos");
  const items = group?.items ?? NO_ITEMS;
  const shown = useExiting(items, todoId);
  const appeared = useAppeared(items.map(todoId), waitingOn, true, { anywhere: true });
  if (!shown.length) return null;
  return <section aria-labelledby={`todos-${waitingOn}`}>
    <SectionHeading id={`todos-${waitingOn}`} count={items.length}
      note={!!group?.due && <span className="shrink-0 font-normal text-warn tabular-nums">{t("groupDue", { count: group.due })}</span>}>{heading}</SectionHeading>
    <ul className="m-0 list-none p-0">
      {shown.map(({ item, exiting }) => <TodoRow key={item.id} item={item} now={now} maxSnoozes={maxSnoozes} actions={actions} exiting={exiting} motion={listMotion(exiting, appeared.has(item.id))} />)}
    </ul>
  </section>;
}

type CloseAction = "done" | "drop";
interface RowActions { close?: (item: WebTodoItem, action: CloseAction) => void; ask?: (ask: TodoAsk) => void }

/**
 * Marking done and deleting: the row goes at once (`hidden`, until a read
 * without it lands), the notice offers Undo, and an item someone touched
 * since it was read is left alone and read again.
 */
function useTodoActions(read: WebTodos | undefined, { bootstrap, refresh: refreshBootstrap }: Mutator, refresh: () => void) {
  const { t } = useTranslation("todos");
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => { setHidden((old) => old.size ? new Set() : old); }, [read]);
  const [toast, setToast] = useState<Notice | null>(null);
  const [stuck, setStuck] = useState<StuckNotice[]>([]);
  const notify = useCallback((text: string, undo?: () => void) => setToast({ key: Date.now(), text, ...(undo ? { undo } : {}) }), []);
  const endToast = useCallback(() => setToast(null), []);
  const dismissStuck = useCallback((id: string) => setStuck((old) => old.filter((notice) => notice.id !== id)), []);

  const reopen = useCallback(async ({ id, title, resolvedAt }: Pick<WebTodoResolution, "id" | "title" | "resolvedAt">) => {
    if (!bootstrap) return;
    dismissStuck(id);
    try {
      await mutate<WebTodoItem>(`/todos/${id}/reopen`, "POST", { resolvedAt }, bootstrap, refreshBootstrap);
      notify(t("toast.reopened", { title }));
    } catch (error) {
      // Kept until dismissed: a todo closed by mistake must not be lost to a dropped request.
      if (error instanceof ApiError && (error.status === 409 || error.status === 404)) notify(t("toast.undoChanged"));
      else setStuck((old) => [...old, { key: Date.now(), id, text: t("toast.undoFailed", { title }), retry: () => void reopen({ id, title, resolvedAt }) }]);
    }
    refresh();
  }, [bootstrap, refreshBootstrap, refresh, notify, dismissStuck, t]);

  const close = useCallback(async (item: WebTodoItem, action: CloseAction) => {
    if (!bootstrap) return;
    focusPast(item.id);
    setHidden((old) => new Set([...old, item.id]));
    try {
      const closed = await mutate<WebTodoResolution>(`/todos/${item.id}/resolve`, "POST", { action, updatedAt: item.updatedAt }, bootstrap, refreshBootstrap);
      notify(action === "done" ? t("toast.done", { title: item.title }) : t("toast.deleted", { title: item.title }), () => void reopen(closed));
    } catch (error) {
      setHidden((old) => new Set([...old].filter((id) => id !== item.id)));
      notify(error instanceof ApiError && (error.status === 409 || error.status === 404) ? t("toast.changed") : t("toast.failed"));
    }
    refresh();
  }, [bootstrap, refreshBootstrap, refresh, notify, reopen, t]);

  return { hidden, close: useCallback((item: WebTodoItem, action: CloseAction) => void close(item, action), [close]),
    toasts: <Toast toast={toast} onDone={endToast} stuck={stuck} onDismissStuck={dismissStuck} /> };
}

/** Focus goes on from a row about to leave: to the next one, the one before it at the end, or the page. */
function focusPast(id: string): void {
  const buttons = [...document.querySelectorAll<HTMLElement>("#study [data-todo-more]")];
  const at = buttons.findIndex((button) => button.dataset.todoMore === id);
  const next = buttons[at + 1] ?? buttons[at - 1] ?? document.getElementById("study");
  requestAnimationFrame(() => next?.focus({ preventScroll: true }));
}

/** The page's first line: what waits on the owner and what is due, and how close the list is to its cap. */
function Summary({ summary, agent }: { summary: TodoSummary; agent: string }) {
  const { t } = useTranslation("todos");
  const left = summary.max - summary.open;
  return <section aria-label={t("summary.label")} className={cn(gutter, "flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] leading-5 text-muted-foreground")}>
    <p className="m-0 flex flex-wrap items-baseline gap-x-1.5">
      <span className="text-foreground tabular-nums" data-testid="todo-waiting">{t("summary.waiting", { count: summary.waiting.owner })}</span>
      <span aria-hidden="true">·</span>
      <span className={cn("tabular-nums", summary.due > 0 && "text-warn")} data-testid="todo-due">{summary.due ? t("summary.due", { count: summary.due }) : t("summary.dueNone")}</span>
    </p>
    <div className="ml-auto flex items-center gap-2.5 text-[12px] tabular-nums">
      <span data-testid="todo-open">{t("summary.open", { open: summary.open, max: summary.max })}</span>
      <Progress value={summary.percent} aria-label={t("summary.progress", { open: summary.open, max: summary.max })}
        className={cn("h-[3px] w-24 bg-foreground/[0.13]", summary.cap !== "ok" && "[&>[data-slot=progress-indicator]]:bg-warn", summary.cap === "full" && "[&>[data-slot=progress-indicator]]:bg-destructive")} />
    </div>
    {summary.cap !== "ok" && <p className={cn("m-0 basis-full text-[12px]", summary.cap === "full" ? "text-destructive" : "text-warn")}>{summary.cap === "full" ? t("summary.full", { agent }) : t("summary.near", { count: left, agent })}</p>}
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
  return <p className={cn(meta, "mt-1 mb-0 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5")}>
    {parts.map((part, i) => <span key={i} className="inline-flex min-w-0 items-baseline gap-x-1.5">{i > 0 && <span aria-hidden="true">·</span>}{part}</span>)}</p>;
}

function TodoRow({ item, now, maxSnoozes, actions, exiting, motion }: { item: WebTodoItem; now: number; maxSnoozes: number; actions: RowActions; exiting: boolean; motion?: string }) {
  const { t } = useTranslation(["todos", "common", "study"]);
  const due = isDue(item, now);
  const snooze = snoozeLabel(item.snoozes, maxSnoozes);
  const review = new Date(item.reviewAt);
  const [menu, setMenu] = useState(false);
  const canAct = !!actions.close || !!actions.ask;
  const press = useLongPress(() => setMenu(true));
  return <li ref={exiting ? measureExit : undefined} inert={exiting} data-todo={item.id} data-due={due || undefined} {...(canAct ? press : {})}
    className={cn(row, "grid grid-cols-[18px_minmax(0,1fr)_auto_auto] items-start gap-x-3 pr-2 transition-colors hover:bg-foreground/[0.04] max-phone:grid-cols-[18px_minmax(0,1fr)_auto] pointer-coarse:select-none [-webkit-touch-callout:none]", motion)}>
    {actions.close ? <DoneButton item={item} close={actions.close} />
      : <span aria-hidden="true" className="mt-[7px] size-1.5 justify-self-center rounded-full bg-muted-foreground/50" />}
    <div className="min-w-0">
      <p className="m-0 text-sm leading-5 font-medium [overflow-wrap:anywhere]">{item.title}</p>
      {item.next !== item.title && <p className="mt-0.5 mb-0 flex gap-1.5 text-[13px] leading-[19px] text-foreground/85 [overflow-wrap:anywhere]">
        <CornerDownRight className="mt-[3px] size-[13px] shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" /><span className="sr-only">{t("next")}</span><span className="min-w-0">{item.next}</span></p>}
      <MetaLine>
        <span className="font-mono text-[11.5px] tabular-nums">{item.id}</span>
        {item.ref && <Ref value={item.ref} />}
        {snooze && <span className={cn(snooze.last && "text-warn")}>{snooze.last ? t("snoozeLast", { snooze: snooze.text }) : snooze.text}{item.snoozeReason ? t("snoozeReason", { reason: item.snoozeReason }) : ""}</span>}
        {item.group && <span>{t("inGroup", { group: item.group })}</span>}
        {item.source === "owner" && <span>{t("addedByYou")}</span>}
      </MetaLine>
    </div>
    <time dateTime={review.toISOString()} title={formatDate(review, { dateStyle: "medium", timeStyle: "short" })} className="max-phone:col-start-2 max-phone:row-start-2 max-phone:mt-1.5 max-phone:justify-self-start">
      {due ? <span className="inline-block rounded-md bg-warn/[0.13] px-2 text-[11.5px] leading-5 font-medium whitespace-nowrap text-warn">{reviewLabel(item.reviewAt, now)}</span>
        : <span className={cn(meta, "leading-5 whitespace-nowrap")}>{reviewLabel(item.reviewAt, now)}</span>}
    </time>
    {canAct && <TodoMenu item={item} actions={actions} open={menu} onOpen={setMenu} />}
  </li>;
}

/** The ring a row starts with: a click marks it done. */
function DoneButton({ item, close }: { item: WebTodoItem; close: NonNullable<RowActions["close"]> }) {
  const { t } = useTranslation("todos");
  return <Tip label={t("actions.done")}>
    <button type="button" data-press="icon" data-todo-done="" aria-label={t("actions.doneFor", { title: item.title })} onClick={() => close(item, "done")}
      className="group/done mt-px grid size-[18px] place-items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-2 focus-visible:ring-offset-background pointer-coarse:-m-[9px] pointer-coarse:mt-[-8px] pointer-coarse:size-9">
      <span className="grid size-[18px] place-items-center rounded-full border-[1.5px] border-muted-foreground/55 transition-colors group-hover/done:border-primary group-hover/done:bg-primary/10 group-active/done:bg-primary/20">
        <Check className="size-3 text-primary opacity-0 transition-opacity group-hover/done:opacity-100" strokeWidth={3} aria-hidden="true" /></span>
    </button>
  </Tip>;
}

/** A row's menu, always there (a right click or a long press on the row opens it too). */
function TodoMenu({ item, actions, open, onOpen }: { item: WebTodoItem; actions: RowActions; open: boolean; onOpen: (open: boolean) => void }) {
  const { t } = useTranslation("todos");
  const { close, ask } = actions;
  const menuRow = "rounded-lg py-1.5 text-[13px]";
  return <div className="-mt-1 flex self-start max-phone:col-start-3 max-phone:row-start-1 pointer-coarse:-mt-2 pointer-coarse:-mr-1">
    <DropdownMenu modal={false} open={open} onOpenChange={onOpen}>
      <DropdownMenuTrigger asChild>
        <button type="button" data-press="icon" data-todo-more={item.id} aria-label={t("actions.more", { title: item.title })} className={iconButton}>
          <Ellipsis className="size-4" strokeWidth={1.75} aria-hidden="true" /></button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48 rounded-xl p-1" onCloseAutoFocus={(e) => { if (document.activeElement && document.activeElement !== document.body) e.preventDefault(); }}>
        {ask && <DropdownMenuItem className={menuRow} data-todo-ask="" onSelect={() => ask({ todo: item.id, title: item.title })}><MessageCircleQuestion strokeWidth={1.75} />{t("actions.chat")}</DropdownMenuItem>}
        {ask && close && <DropdownMenuSeparator />}
        {close && <><DropdownMenuItem className={menuRow} onSelect={() => close(item, "done")}><Check strokeWidth={1.75} />{t("actions.done")}</DropdownMenuItem>
          <DropdownMenuItem className={menuRow} variant="destructive" data-todo-delete="" onSelect={() => close(item, "drop")}><Trash2 strokeWidth={1.75} />{t("actions.delete")}</DropdownMenuItem></>}
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}

function Recent({ recent, more, now, agent }: { recent: WebTodoResolution[]; more: boolean; now: number; agent: string }) {
  const { t } = useTranslation(["todos", "common", "study"]);
  return <Collapsible asChild><section aria-label={t("recent.heading")}>
    <CollapsibleTrigger data-press="control" className="group mb-0.5 flex cursor-pointer items-center gap-1.5 rounded-md px-3 text-[12px] leading-[18px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-offset-0">
      <ChevronRight className="-ml-0.5 size-3 shrink-0 transition-transform group-data-[state=open]:rotate-90" aria-hidden="true" />
      {t("recent.heading")}
      <span className="ml-0.5 font-normal tabular-nums">{more ? t("recent.latest", { count: recent.length }) : recent.length}</span>
    </CollapsibleTrigger>
    <CollapsibleContent>
      <ul className="m-0 list-none p-0">{recent.map((item) => {
        const done = item.resolution === "done";
        const at = new Date(item.resolvedAt);
        return <li key={item.id} data-todo={item.id} className="grid grid-cols-[18px_minmax(0,1fr)_auto] items-start gap-x-3 px-3 py-[7px] max-phone:grid-cols-[18px_minmax(0,1fr)]">
          {done ? <Check className="mt-[3px] size-3.5 justify-self-center text-primary" strokeWidth={2.25} aria-hidden="true" /> : <Minus className="mt-[3px] size-3.5 justify-self-center text-muted-foreground" strokeWidth={2.25} aria-hidden="true" />}
          <div className="min-w-0">
            <p className={cn("m-0 text-[13px] leading-[19px] [overflow-wrap:anywhere]", !done && "text-muted-foreground line-through decoration-muted-foreground/50")}>{item.title}</p>
            <MetaLine>
              <span className="font-mono text-[11.5px] tabular-nums">{item.id}</span>
              {item.reason && <span className="[overflow-wrap:anywhere]">{item.reason}</span>}
              {item.evidence && <Ref value={item.evidence} />}
              {item.group && <span>{t("inGroup", { group: item.group })}</span>}
            </MetaLine>
          </div>
          <time dateTime={at.toISOString()} title={formatDate(at, { dateStyle: "medium", timeStyle: "short" })} className={cn(meta, "leading-[19px] whitespace-nowrap max-phone:col-start-2 max-phone:mt-1")}>
            {t(done ? "recent.done" : "recent.dropped", { when: closedLabel(item.resolvedAt, now), who: item.resolvedBy === "owner" ? t("recent.you") : agent })}
          </time>
        </li>;
      })}</ul>
    </CollapsibleContent>
  </section></Collapsible>;
}
