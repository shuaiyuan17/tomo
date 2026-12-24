import { useEffect, useRef, useState } from "react";
import { useAgentName } from "./agent-name.js";
import { useTranslation } from "./i18n/index.js";
import { FoldVertical } from "lucide-react";
import { ApiError, requestCompact, type WebBootstrap } from "./api.js";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { COMPACT_DONE_MS, COMPACT_NOTICE_MS, compactButton, compactError } from "./compact.js";
import type { WebCompactState } from "../../src/web/protocol.js";

/**
 * Asks Tomo to compact the owner's session (Tomo runs the lcm compact skill
 * itself). Disabled while tasks run: the server refuses then too. A light
 * non-modal Popover confirms.
 */
export function CompactButton({ bootstrap, refresh, ownerSession, running, request }:
  { bootstrap?: WebBootstrap; refresh: () => Promise<WebBootstrap>; ownerSession: boolean; running: number; request?: WebCompactState }) {
  const [open, setOpen] = useState(false);
  const agent = useAgentName();
  const { t } = useTranslation();
  /** The refusal code (worded at render); null: none. */
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // When this browser saw the request reach its current state (local clock).
  const [seenAt, setSeenAt] = useState(() => Date.now());
  const errorTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(errorTimer.current), []);
  useEffect(() => { setSeenAt(Date.now()); setNow(Date.now()); }, [request?.requestId, request?.state]);
  const button = compactButton({ ownerSession, running, request, seenAt, now });
  // Only schedule a one-shot wake-up while a timed state ("done" or a refusal/failure notice) is active. From the
  // request, not the button: running tasks hide a notice (the button is "busy"), and its time must pass meanwhile.
  const holds = request?.state === "done" ? COMPACT_DONE_MS : request && request.state !== "accepted" ? COMPACT_NOTICE_MS : 0;
  const expiresIn = now - seenAt < holds ? holds - (now - seenAt) : null;
  useEffect(() => {
    if (expiresIn === null) return;
    const t = setTimeout(() => setNow(Date.now()), expiresIn + 20);
    return () => clearTimeout(t);
  }, [expiresIn, seenAt]);
  if (button.state === "hidden") return null;
  const confirm = async () => {
    setOpen(false); setError(null);
    if (!bootstrap) return;
    try { await requestCompact(bootstrap, refresh); }
    catch (err) {
      setError(err instanceof ApiError ? err.code : "");
      clearTimeout(errorTimer.current);
      errorTimer.current = setTimeout(() => setError(null), COMPACT_NOTICE_MS);
    }
  };
  // Out of the way until the row is pointed at or focused; a touch screen has neither, so it stays, dimmed.
  const quiet = !open && error === null && (button.state === "busy" || (button.state === "ready" && !button.note));
  // Its notes hang from the row (the nearest positioned box), not from here: numbers stand to its right.
  return <span className={cn("inline-flex items-center gap-1 transition-[--fade]", quiet ? "fade-0 group-hover/context:fade-100 focus-within:fade-100 pointer-coarse:fade-70 [@media(hover:none)]:fade-70" : "fade-100")}>
    {/* In the row, before the icon: a narrow sidebar never lays them over the name. */}
    {button.state === "requested" && <span className="text-[11px] whitespace-nowrap"><span className="shimmer">{t("compact.requested")}</span></span>}
    {button.state === "done" && <span role="status" className="text-[11px] whitespace-nowrap text-muted-foreground">{t("compact.done")}</span>}
    <Popover open={open} onOpenChange={setOpen}>
      <Tip label={button.label}>
        <span className="inline-flex">
          <PopoverTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={button.label} disabled={button.state === "busy" || button.state === "requested"}
              className={cn("-my-1 size-7 translate-y-0.5 rounded-lg text-muted-foreground max-phone:-my-2 max-phone:size-9 hover:bg-foreground/[0.07] hover:text-foreground disabled:opacity-40 [&_svg:not([class*='size-'])]:size-3.5",
                button.state === "requested" && "disabled:opacity-100")}>
              <FoldVertical strokeWidth={1.75} className={cn(button.state === "requested" && "animate-pulse")} /></Button>
          </PopoverTrigger>
        </span>
      </Tip>
      <PopoverContent align="end" className="w-56 rounded-xl p-3 text-[13px]">
        <p className="m-0 mb-2.5">{t("compact.confirm", { agent })}</p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" className="h-7 rounded-lg text-[12px]" onClick={() => setOpen(false)}>{t("action.cancel")}</Button>
          <Button size="sm" className="h-7 rounded-lg text-[12px]" onClick={() => void confirm()}>{t("compact.action")}</Button>
        </div>
      </PopoverContent>
    </Popover>
    {button.state === "ready" && button.note && error === null && <span role="status" className="absolute top-9 right-0 z-10 w-52 rounded-lg max-[800px]:w-44 border bg-popover px-2 py-1.5 text-[11.5px] text-muted-foreground shadow-sm">{button.note}</span>}
    {error !== null && <span role="status" className="absolute top-9 right-0 z-10 w-52 rounded-lg max-[800px]:w-44 border bg-popover px-2 py-1.5 text-[11.5px] text-muted-foreground shadow-sm">{compactError(error)}</span>}
  </span>;
}
