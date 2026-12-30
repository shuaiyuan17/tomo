import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { useToggleHeight } from "./motion.js";
import { useTranslation } from "./i18n/index.js";
import { Text } from "./markdown.js";

/** Lines shown before the rest is asked for. */
const LINES = 3;

/**
 * What the owner's main conversation left a project, on the project's page:
 * neither side of this conversation said it, so it is no message of either,
 * only a quiet line saying where it came from, its first lines, and the rest
 * on demand. Its markdown is rendered, in the line's own small muted type.
 */
export function MainConversationLine({ id, text, meta, className }: { id: string; text: string; /** Its time, as a message's header has it. */ meta: ReactNode; className: string }) {
  const { t } = useTranslation(["chat", "activity"]);
  const [open, setOpen] = useState(false);
  // A first guess; once laid out, whether the clamp actually cut it.
  const [long, setLong] = useState(() => text.split("\n").length > LINES || text.length > LINES * 90);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, open]);
  useToggleHeight(ref, open, { clamp: true });
  return <article id={id} tabIndex={-1} data-slot="main-line" className={className}>
    <div className="mb-1 flex items-baseline gap-3 text-micro text-muted-foreground"><span data-slot="main-line-source">{t("chat:message.fromMain")}</span>{meta}</div>
    <div ref={ref} data-slot="main-line-text" className={cn("markdown main-line-text max-w-[34rem] text-muted-foreground", !open && "line-clamp-3")}><Text breaks>{text}</Text></div>
    {long && <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
      className="mt-1 -ml-1 rounded px-1 text-meta text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">{open ? t("activity:card.showLess") : t("activity:card.showAll")}</button>}
  </article>;
}
