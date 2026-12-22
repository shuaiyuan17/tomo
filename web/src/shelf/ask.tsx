import { Library } from "lucide-react";
import { cn } from "@/lib/utils";
import { i18n } from "../i18n/index.js";
import { shelfHash } from "./route.js";

/**
 * "Ask about this": the Shelf hands a file to the owner's composer (which
 * takes it when it shows the owner's conversation), and a message that asked
 * about one shows its card, which opens it on the Shelf.
 */
export interface ShelfAsk { path: string; title: string }

let waiting: ShelfAsk | null = null;
const listeners = new Set<() => void>();

/** Called by the Shelf: the owner's composer takes it (now, or when it next mounts). */
export function askAboutShelf(ask: ShelfAsk): void {
  waiting = ask;
  for (const listener of listeners) listener();
}
/** The file waiting to be asked about, once: whoever takes it clears it. */
export function takeShelfAsk(): ShelfAsk | null {
  const ask = waiting;
  waiting = null;
  return ask;
}
export function onShelfAsk(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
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

/** A message's card for the Shelf file it asked about: its title; opens it on the Shelf. */
export function ShelfAskCard({ ask, className }: { ask: ShelfAsk; className?: string }) {
  return <a href={shelfAddress(ask.path)} data-shelf-ask-card={ask.path} data-press="card" aria-label={i18n.t("chat:shelfAsk.open", { title: ask.title })}
    className={cn("my-1.5 inline-flex max-w-[min(320px,100%)] min-w-0 items-center gap-2.5 rounded-xl border bg-card/70 px-3 py-2 text-foreground no-underline transition-[background-color,scale] hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none", className)}>
    <Library className="size-5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
    <span className="flex min-w-0 flex-1 flex-col leading-tight">
      <span className="truncate font-sans text-[13px]">{ask.title}</span>
      <span className="font-sans text-[11px] text-muted-foreground">{i18n.t("chat:shelfAsk.where")}</span></span>
  </a>;
}
