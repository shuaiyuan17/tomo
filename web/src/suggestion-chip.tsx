import { Sparkles } from "lucide-react";
import { AnimatePresence, m, useIsPresent } from "motion/react";
import { entrance, RISE } from "./motion.js";
import { cn } from "@/lib/utils";
import { i18n } from "./i18n/index.js";

/** RISE, spelled as one `transform`: that (not Motion's `y`) the browser runs by itself, so a page busy with a reply does not make it stutter. */
const START = { opacity: 0, transform: `translateY(${RISE.initial.y}px)` };
const MOVE = { animate: { opacity: 1, transform: "translateY(0px)", transition: RISE.animate.transition }, exit: { ...START, transition: RISE.exit.transition } } as const;

/**
 * The SDK's predicted next message, above the composer: a click puts it in
 * the draft. Its room opens and closes at once (the conversation above glides
 * to its new place: chat-glide.ts) and the chip only fades and rises in that
 * room, like a new bubble, so nothing is laid out frame by frame. On its way
 * out it takes no room: it fades where it was, over the list that comes down.
 * `scope`: another conversation starts over, with nothing playing.
 */
export function SuggestionChip({ text, scope, onPick }: { text?: string; scope: string; onPick: (text: string) => void }) {
  return <div data-slot="suggestion" className={cn("relative", text ? "h-[42px]" : "h-0")}>
    <AnimatePresence key={scope} initial={false}>{text && <Chip key="chip" text={text} onPick={onPick} />}</AnimatePresence></div>;
}

function Chip({ text, onPick }: { text: string; onPick: (text: string) => void }) {
  // On its way out it is no longer offered: hidden from assistive technology, not focusable or clickable.
  const present = useIsPresent();
  return <m.div initial={entrance(START)} {...MOVE} aria-hidden={present ? undefined : true} inert={!present || undefined} className={cn("absolute bottom-2 left-0 flex max-w-full", !present && "pointer-events-none")}>
    <button type="button" data-press="control" onClick={() => onPick(text)} title={i18n.t("chat:composer.suggestion")}
      className="flex h-[34px] min-w-0 max-w-full items-center gap-1.5 rounded-full border bg-card px-3 text-left text-[12.5px] text-muted-foreground shadow-xs transition-[color,border-color,scale] hover:border-muted-foreground/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
      <Sparkles className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" /><span className="truncate">{text}</span></button></m.div>;
}
