import { CheckSquare, Library, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { i18n } from "./i18n/index.js";
import { shelfHash } from "./shelf/route.js";

/**
 * "Chat about this" on a Shelf file or a todo: the page hands
 * the thing to the composer (which takes it when it shows the conversation it
 * is for), and a message that asked about one shows its card, which
 * opens it where it lives.
 */
/** `quote`: the passage selected in the file. */
export interface ShelfAsk { path: string; title: string; quote?: string }
export interface TodoAsk { todo: string; title: string }
export type Ask = ShelfAsk | TodoAsk;

let waiting: { ask: Ask; to: string } | null = null;
const listeners = new Set<() => void>();

/** The composer of the conversation `to` takes it (now, or once it shows that conversation). */
export function askAbout(ask: Ask, to: string): void {
  waiting = { ask, to };
  for (const listener of listeners) listener();
}
/** What is waiting to be asked about in the conversation `sessionId`, once: whoever takes it clears it. */
export function takeAsk(sessionId: string): Ask | null {
  if (waiting?.to !== sessionId) return null;
  const { ask } = waiting;
  waiting = null;
  return ask;
}
export function onAsk(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const askIcon = (ask: Ask): LucideIcon => "todo" in ask ? CheckSquare : Library;

/** What a request (the server's copy of a sent message) asked about. */
export function askOf(request: { shelf?: { path: string; title?: string; quote?: string }; todo?: { id: string; title: string } }): Ask | undefined {
  if (request.shelf) return { path: request.shelf.path, title: request.shelf.title ?? request.shelf.path, ...(request.shelf.quote ? { quote: request.shelf.quote } : {}) };
  return request.todo && { todo: request.todo.id, title: request.todo.title };
}

/** Focuses the Shelf's row for the file, if it is on screen; whether it was. */
export function focusShelfRow(path: string): boolean {
  const row = document.querySelector<HTMLElement>(`[data-shelf-path="${CSS.escape(path)}"] > button`);
  row?.focus();
  return !!row && document.activeElement === row;
}

/** `<name>` or `<folder>/<name>` to the Shelf's address for it. */
function shelfAddress(path: string): string {
  const [first, second] = path.split("/");
  return second === undefined ? shelfHash(first) : shelfHash(second, first);
}

/** A message's card for what it asked about: its title; opens it on the Shelf, or the Study's Todos. */
export function AskCard({ ask, className }: { ask: Ask; className?: string }) {
  const todo = "todo" in ask;
  const Icon = askIcon(ask);
  const quote = todo ? undefined : ask.quote;
  return <a href={todo ? "#study/todos" : shelfAddress(ask.path)} {...todo ? { "data-todo-ask-card": ask.todo } : { "data-shelf-ask-card": ask.path }} data-press="card"
    aria-label={todo ? i18n.t("chat:todoAsk.open", { title: ask.title }) : i18n.t("chat:shelfAsk.open", { title: ask.title })}
    className={cn("my-1.5 inline-flex max-w-[min(320px,100%)] min-w-0 items-center gap-x-2.5 rounded-xl border bg-card/70 px-3 py-2 text-foreground no-underline transition-[background-color,scale] hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none", quote && "flex-wrap gap-y-2 py-2.5", className)}>
    {quote && <span data-shelf-ask-quote="" className="line-clamp-4 w-full font-sans text-ui leading-relaxed [overflow-wrap:anywhere]">{quote}</span>}
    <Icon className="size-5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
    <span className="flex min-w-0 flex-1 flex-col *:leading-tight">
      <span className="truncate font-sans text-ui">{ask.title}</span>
      <span className="font-sans text-micro text-muted-foreground">{todo ? i18n.t("chat:todoAsk.where") : i18n.t("chat:shelfAsk.where")}</span></span>
  </a>;
}
