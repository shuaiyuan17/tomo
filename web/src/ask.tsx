import { CheckSquare, Library, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { i18n } from "./i18n/index.js";
import { shelfHash } from "./shelf/route.js";

/**
 * "Chat about this" on a Shelf file or a todo: the page hands
 * the thing to the owner's composer (which takes it when it shows the owner's
 * conversation), and a message that asked about one shows its card, which
 * opens it where it lives.
 */
export interface ShelfAsk { path: string; title: string }
export interface TodoAsk { todo: string; title: string }
export type Ask = ShelfAsk | TodoAsk;

let waiting: Ask | null = null;
const listeners = new Set<() => void>();

/** The owner's composer takes it (now, or when it next mounts). */
export function askAbout(ask: Ask): void {
  waiting = ask;
  for (const listener of listeners) listener();
}
/** What is waiting to be asked about, once: whoever takes it clears it. */
export function takeAsk(): Ask | null {
  const ask = waiting;
  waiting = null;
  return ask;
}
export function onAsk(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const askIcon = (ask: Ask): LucideIcon => "todo" in ask ? CheckSquare : Library;

/** What a request (the server's copy of a sent message) asked about. */
export function askOf(request: { shelf?: { path: string; title?: string }; todo?: { id: string; title: string } }): Ask | undefined {
  if (request.shelf) return { path: request.shelf.path, title: request.shelf.title ?? request.shelf.path };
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
  return <a href={todo ? "#study/todos" : shelfAddress(ask.path)} {...todo ? { "data-todo-ask-card": ask.todo } : { "data-shelf-ask-card": ask.path }} data-press="card"
    aria-label={todo ? i18n.t("chat:todoAsk.open", { title: ask.title }) : i18n.t("chat:shelfAsk.open", { title: ask.title })}
    className={cn("my-1.5 inline-flex max-w-[min(320px,100%)] min-w-0 items-center gap-2.5 rounded-xl border bg-card/70 px-3 py-2 text-foreground no-underline transition-[background-color,scale] hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none", className)}>
    <Icon className="size-5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
    <span className="flex min-w-0 flex-1 flex-col leading-tight">
      <span className="truncate font-sans text-[13px]">{ask.title}</span>
      <span className="font-sans text-[11px] text-muted-foreground">{todo ? i18n.t("chat:todoAsk.where") : i18n.t("chat:shelfAsk.where")}</span></span>
  </a>;
}
