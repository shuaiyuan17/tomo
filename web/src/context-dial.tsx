import { memo, useState } from "react";
import { FoldVertical } from "lucide-react";
import type { WebCompactState, WebSession } from "../../src/web/protocol.js";
import type { WebBootstrap } from "./api.js";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { formatCompact, formatNumber } from "./i18n/format.js";
import { useTranslation } from "./i18n/index.js";
import { MeterRow } from "./meter-row.js";
import type { CompactButton } from "./compact.js";
import { useCompact } from "./use-compact.js";

type Tone = "warn" | "destructive" | undefined;
const toneOf = (share: number | undefined): Tone => share === undefined || share < 0.8 ? undefined : share >= 0.95 ? "destructive" : "warn";
/** "~780K / 1M"; `~`: estimated. */
const figures = (usage: WebSession["stats"]) => `${usage.contextEstimated ? "~" : ""}${formatCompact(usage.contextUsed, 0)} / ${formatCompact(usage.contextMax, 0)}`;

/** From here the number stands beside the ring. */
const SAY_FROM = 0.5;

/**
 * The selected conversation's context window: a ring beside "Your
 * conversations", which opens the figures and, for the owner's own
 * conversation, Compact.
 */
export const ContextDial = memo(function ContextDial({ session, bootstrap, refresh, running, request }: {
  session: WebSession; bootstrap?: WebBootstrap; refresh: () => Promise<WebBootstrap>; running: number; request?: WebCompactState;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { button, notice, ask } = useCompact({ bootstrap, refresh, ownerSession: session.id === bootstrap?.ownerId, running, request });
  const usage = session.stats;
  const share = usage.contextMax ? Math.min(1, usage.contextUsed / usage.contextMax) : undefined;
  const tone = toneOf(share);
  const percent = share === undefined ? undefined : formatNumber(share, { style: "percent" });
  const requested = button.state === "requested";
  const name = [percent === undefined ? t("context.heading") : t("context.used", { percent }), requested && button.label].filter(Boolean).join(t("format.separator"));
  return <>
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {/* The target is 44px under a finger; the ring and its chip stay the size they are. */}
        <button type="button" aria-label={name} title={share === undefined ? undefined : figures(usage)}
          className="group/dial -my-0.5 -mr-1.5 flex h-6 shrink-0 items-center justify-end outline-hidden max-phone:-my-3 max-phone:h-11 max-phone:min-w-11 pointer-coarse:-my-3 pointer-coarse:h-11 pointer-coarse:min-w-11">
          <span className={cn("inline-flex h-6 items-center gap-1.5 rounded-md px-1.5 text-[12px] tabular-nums text-muted-foreground transition-colors group-hover/dial:bg-foreground/[0.06] group-hover/dial:text-foreground group-focus-visible/dial:ring-2 group-focus-visible/dial:ring-ring group-aria-expanded/dial:bg-foreground/[0.06]",
            tone === "warn" && "font-medium text-warn group-hover/dial:text-warn", tone === "destructive" && "font-medium text-destructive group-hover/dial:text-destructive")}>
            {share !== undefined && share >= SAY_FROM && <span>{percent}</span>}
            {requested ? <FoldVertical aria-hidden="true" data-compacting="" strokeWidth={1.75} className="size-3.5 animate-pulse" /> : <Ring share={share ?? 0} tone={tone} />}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={8} aria-label={t("context.heading")}
        className="max-h-(--radix-popover-content-available-height) w-60 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-xl p-3 text-[13px]">
        <Figures usage={usage} share={share} tone={tone} />
        {button.state !== "hidden" && <Compact button={button} notice={notice} strong={!!tone} onAsk={() => void ask()} />}
      </PopoverContent>
    </Popover>
    {/* The popover closed: what came of the request still says itself, under the ring. */}
    {!open && notice && <span role="status" className="absolute top-full right-0 z-10 mt-1 w-max max-w-52 rounded-lg border bg-popover px-2 py-1.5 text-[11.5px] text-muted-foreground shadow-sm max-[800px]:max-w-44">{notice}</span>}
  </>;
});

function Figures({ usage, share, tone }: { usage: WebSession["stats"]; share: number | undefined; tone: Tone }) {
  const { t } = useTranslation();
  if (share === undefined) return <p className="m-0 text-[12px] leading-snug text-muted-foreground">{t("context.empty")}</p>;
  return <MeterRow name={t("context.name")} label={t("context.progress")} detail={figures(usage)} value={formatNumber(share, { style: "percent" })} percent={share * 100} tone={tone}
    title={`${formatNumber(usage.contextUsed)} / ${formatNumber(usage.contextMax)}${t("format.separator")}${usage.contextEstimated ? t("context.estimated") : t("context.reported")}`} />;
}

function Compact({ button, notice, strong, onAsk }: { button: CompactButton; notice?: string; strong: boolean; onAsk: () => void }) {
  const { t } = useTranslation();
  const requested = button.state === "requested";
  return <>
    <p role="status" className="m-0 mt-3 text-[12px] leading-snug text-muted-foreground">{notice ?? (button.state === "busy" ? button.label : t("compact.hint"))}</p>
    <div className="mt-2.5 flex justify-end">
      {/* aria-disabled, not disabled: it keeps the focus it was pressed with. */}
      <Button size="sm" variant={strong ? "default" : "outline"} aria-label={requested ? button.label : t("compact.label")} aria-disabled={requested || button.state === "busy" || undefined} onClick={onAsk}
        className="h-7 rounded-lg text-[12px] aria-disabled:cursor-default aria-disabled:opacity-50 max-phone:h-9">
        {requested ? t("compact.requested") : t("compact.action")}</Button>
    </div>
  </>;
}

const AROUND = 2 * Math.PI * 6;

function Ring({ share, tone }: { share: number; tone?: Tone }) {
  return <svg viewBox="0 0 16 16" aria-hidden="true" className="size-3.5 shrink-0 -rotate-90 fill-none [stroke-width:2.25]">
    <circle cx="8" cy="8" r="6" className="stroke-foreground/[0.14]" />
    {share > 0 && <circle cx="8" cy="8" r="6" data-ring="" strokeLinecap="round" strokeDasharray={`${share * AROUND} ${AROUND}`}
      className={tone === "warn" ? "stroke-warn" : tone === "destructive" ? "stroke-destructive" : "stroke-primary"} />}
  </svg>;
}
