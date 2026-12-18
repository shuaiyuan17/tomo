import { CornerDownRight } from "lucide-react";
import { AnimatePresence, m, useIsPresent } from "motion/react";
import { entrance, FADE } from "./motion.js";
import { i18n } from "./i18n/index.js";

/**
 * The SDK's predicted next message: a click puts it in the draft. It shows in
 * the empty room there always is between the last message and the composer
 * (the status line, when that has nothing to say, and the gap over it), fades
 * in and out where it is, and never takes room of its own: nothing in the
 * conversation moves for it. One line, cut where it does not fit.
 * `scope`: another conversation starts over, with nothing playing.
 */
export function SuggestionChip({ text, scope, onPick }: { text?: string; scope: string; onPick: (text: string) => void }) {
  return <AnimatePresence key={scope} initial={false}>{text && <Chip key="chip" text={text} onPick={onPick} />}</AnimatePresence>;
}

function Chip({ text, onPick }: { text: string; onPick: (text: string) => void }) {
  // On its way out it is no longer offered: hidden from assistive technology, not focusable or clickable.
  const present = useIsPresent();
  return <m.div data-slot="suggestion" initial={entrance({ opacity: 0 })} animate={{ opacity: 1, transition: FADE.in }} exit={{ opacity: 0, transition: FADE.out }}
    aria-hidden={present ? undefined : true} inert={!present || undefined} className="absolute bottom-2 left-0 flex max-w-full">
    <button type="button" data-press="control" onClick={() => onPick(text)} title={i18n.t("chat:composer.suggestion")}
      className="group/chip flex h-[30px] min-w-0 max-w-full items-center gap-1.5 rounded-full border border-border/65 bg-card/55 px-2.5 text-left text-[12px] text-muted-foreground transition-[color,background-color,border-color,box-shadow,scale] hover:border-border hover:bg-card hover:text-foreground hover:shadow-(--shadow-card) focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
      <CornerDownRight className="size-3 shrink-0 text-primary/70 transition-colors group-hover/chip:text-primary" strokeWidth={2} aria-hidden="true" /><span className="truncate">{text}</span></button></m.div>;
}
