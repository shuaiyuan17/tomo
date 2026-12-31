import { useCallback, useMemo, useState } from "react";
import { AnimatePresence, m } from "motion/react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ChunkBoundary } from "./chunk-boundary.js";
import { chunk } from "./chunk.js";
import { i18n, useTranslation } from "./i18n/index.js";
import { lazyView } from "./lazy-view.js";
import { entrance, FADE } from "./motion.js";
import { conversationWork, type TaskWork } from "./tasks.js";
import { useWebSelector, type WebStore } from "./use-web.js";
import { WorkLine } from "./work-line.js";

const loadWorkPanel = chunk(() => import("./work-panel.js"));
const WorkPanel = lazyView(loadWorkPanel, (module) => module.WorkPanel);

/**
 * The subagents, commands and Monitors a conversation started, at the end of its status line: nothing while none runs,
 * and it fades in and out in the room that line always has, so nothing in the conversation moves for it
 * (a command the turn waits on can come and go in seconds). Opened, it floats over the messages, and stays
 * until closed though the last one ends meanwhile: what is being read is not taken away.
 */
export function ConversationWork({ store, sessionId }: { store: WebStore; sessionId: string }) {
  useTranslation("tasks");
  const tasks = useWebSelector(store, (s) => s.tasks);
  const work = useMemo(() => conversationWork(tasks, sessionId), [tasks, sessionId]);
  const [held, setHeld] = useState(false);
  return <AnimatePresence initial={false}>{(work.running > 0 || held) && <m.div key="work" data-testid="conversation-work"
    initial={entrance({ opacity: 0 })} animate={{ opacity: 1, transition: FADE.in }} exit={{ opacity: 0, transition: FADE.out }}
    className="relative -top-0.5 flex max-w-1/2 min-w-0 shrink-0 self-end"><Work store={store} work={work} onHeld={setHeld} /></m.div>}</AnimatePresence>;
}

function Work({ store, work, onHeld }: { store: WebStore; work: TaskWork; onHeld: (held: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const change = useCallback((next: boolean) => { setOpen(next); onHeld(next); }, [onHeld]);
  const close = useCallback(() => change(false), [change]);
  return <Popover open={open} onOpenChange={change}>
    {/* The line is as high as the status line's; its target is taller. */}
    <PopoverTrigger asChild><WorkLine work={work} open={open} onPointerEnter={() => void loadWorkPanel()}
      className="relative h-5 min-w-0 after:absolute after:-inset-x-1 after:-top-3 after:-bottom-2" /></PopoverTrigger>
    <PopoverContent side="top" align="end" sideOffset={8} collisionPadding={14} aria-label={i18n.t("tasks:subsession.work.heading")}
      onCloseAutoFocus={(event) => {
        // Once it has faded out: whoever has moved on by then (to a menu, which losing focus would close) keeps the keyboard.
        if (document.activeElement && document.activeElement !== document.body) { event.preventDefault(); return; }
        // With the last one ended the line goes too: focus stays by the conversation, not on the page.
        if (work.running === 0) { event.preventDefault(); document.getElementById("conversation")?.focus({ preventScroll: true }); }
      }}
      // The placed box has one height, its surface at the foot of it: placed anew each time a row opens, it would lie over the line for a frame.
      // The slot name, which the floating shadow goes by, is the surface's: on the box it would draw an empty frame.
      data-slot="popover-frame"
      className="pointer-events-none flex h-[min(26rem,var(--radix-popover-content-available-height))] w-[min(30rem,calc(100vw-1.75rem))] flex-col justify-end border-0 bg-transparent p-0 shadow-none">
      <div data-slot="popover-content" className="pointer-events-auto flex min-h-0 flex-col overflow-hidden rounded-xl bg-popover p-1.5">
        <ChunkBoundary what={i18n.t("tasks:subsession.work.heading")} className="min-h-16"><WorkPanel store={store} work={work} onEmpty={close} /></ChunkBoundary>
      </div>
    </PopoverContent>
  </Popover>;
}
