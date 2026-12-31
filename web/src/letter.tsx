import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, MessageCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { useActivityEnv } from "./activity-env.js";
import { useTranslation } from "./i18n/index.js";
import type { ProjectRef } from "./left-by.js";
import { Text } from "./markdown.js";
import { messageDateTime, messageTime } from "./message-meta.js";
import { useToggleHeight } from "./motion.js";
import { SpaceIcon } from "./space-icon.js";

/**
 * What the owner's main conversation and a project, or two projects, write to each other. Neither side of the
 * conversation on screen said it to the other, so it is no bubble and no reply: a head with who wrote it, to whom and
 * when, and the words under it. Come or gone, it is the same head with its two ends changed over.
 */

/** One end of a letter: the main conversation, the conversation on screen, or a project. */
export type LetterEnd = "main" | "here" | ProjectRef;

/** By its name and icon in the sidebar, so a rename shows at once. */
function useEnd(end: LetterEnd): { name: string; icon: ReactNode } {
  const { t } = useTranslation("chat");
  const { sessions, sessionId, ownerConversation } = useActivityEnv();
  if (end === "main" || (end === "here" && ownerConversation)) return { name: t("letter.main"), icon: <MessageCircle aria-hidden="true" strokeWidth={1.75} className="size-4 shrink-0" /> };
  const id = end === "here" ? sessionId : end.sessionId, listed = sessions.find((s) => s.id === id);
  return { name: listed?.title ?? (end === "here" ? "" : end.title), icon: <SpaceIcon icon={listed?.icon} /> };
}

/** Lines shown before the rest is asked for. */
const LINES = 3;

function Words({ text }: { text: string }) {
  const { t } = useTranslation("activity");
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
  return <>
    <div ref={ref} data-slot="letter-text" className={cn("markdown letter-text max-w-[36rem]", !open && "line-clamp-3")}><Text breaks>{text}</Text></div>
    {long && <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
      className="mt-1 -ml-1 rounded px-1 text-meta text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">{open ? t("card.showLess") : t("card.showAll")}</button>}
  </>;
}

export function Letter({ from, to, text, at }: { from: LetterEnd; to: LetterEnd; text: string; at: number | undefined }) {
  const { t } = useTranslation("chat");
  const sender = useEnd(from), reader = useEnd(to);
  return <div data-slot="letter" className="flex gap-3 font-sans max-phone:gap-2.5">
    <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center rounded-full bg-fill text-foreground">{sender.icon}</span>
    <div className="min-w-0 flex-1">
      <div className="flex min-h-7 items-center gap-1.5 text-ui">
        <span data-slot="letter-from" className="min-w-0 truncate font-semibold text-foreground">{sender.name}</span>
        {reader.name && <><ArrowRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} /><span className="sr-only">{t("letter.to")}</span>
          <span data-slot="letter-to" className="min-w-0 truncate text-muted-foreground">{reader.name}</span></>}
        {at !== undefined && <time dateTime={new Date(at).toISOString()} title={messageDateTime(at)} className="ml-1.5 shrink-0 text-micro text-muted-foreground tabular-nums">{messageTime(at)}</time>}
      </div>
      <Words text={text} />
    </div></div>;
}
