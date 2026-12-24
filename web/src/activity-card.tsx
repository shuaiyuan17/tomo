import { memo, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { BracesIcon } from "lucide-react";
import type { ToolActivity } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { RunningMark } from "./running-mark.js";
import { activityIcon, knownActivity } from "./activity.js";
import { stateOf, type CallState } from "./left-facts.js";
import { RawPanel } from "./raw-call.js";
import { callDuration, elapsedSince, type ToolRow } from "./subagent.js";
import { useNow } from "./use-now.js";
import { useToggleHeight } from "./motion.js";
import { useTranslation } from "./i18n/index.js";

// i18n-dynamic: activity:card.via.*
// i18n-dynamic: activity:card.access.*
// i18n-dynamic: activity:card.permission*
// i18n-dynamic: activity:card.credential*

/** A request for the owner's yes, as a framed card among the turn's steps (docs/web-ui.md, "Requests"). */

const HEADS = {
  permission: { running: "card.permissionAsking", unknown: "card.permissionAsking", error: "card.permissionFailed", done: "card.permission" },
  credential: { running: "card.credentialAsking", unknown: "card.credentialAsking", error: "card.credentialFailed", done: "card.credential" },
} as const;
const ACCESS = { read: "card.access.read", write: "card.access.write" } as const;
/** A request's reason: its first lines, and the rest on demand. */
function Quote({ text, lines }: { text: string; lines: 2 | 3 }) {
  const { t } = useTranslation("activity");
  const [open, setOpen] = useState(false);
  // A first guess; once laid out, whether the clamp actually cut it.
  const [long, setLong] = useState(() => text.split("\n").length > lines || text.length > lines * 80);
  const ref = useRef<HTMLParagraphElement>(null);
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
  return <div className="mt-1">
    <p ref={ref} data-slot="activity-quote" className={cn("m-0 whitespace-pre-wrap [overflow-wrap:anywhere] text-[12.5px] leading-relaxed text-muted-foreground", !open && (lines === 2 ? "line-clamp-2" : "line-clamp-3"))}>{text}</p>
    {long && <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
      className="mt-1 rounded px-1 text-[11.5px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">{open ? t("card.showLess") : t("card.showAll")}</button>}
  </div>;
}

/** `rawOpen` is kept by the chat (by call id) so paging and live updates do not close it. */
function Card({ row, state, head, children, footer, rawOpen, onRawOpen }: {
  row: ToolRow; state: CallState; head: string; children?: ReactNode; footer?: ReactNode; rawOpen: boolean; onRawOpen: (open: boolean) => void;
}) {
  const { t } = useTranslation(["activity", "chat"]);
  const Icon = state === "running" ? RunningMark : activityIcon(row) ?? BracesIcon;
  const now = useNow(state === "running");
  const time = state === "running" ? elapsedSince(row.ts, now) : callDuration(row);
  const headId = useId();
  return <section role="group" aria-labelledby={headId} data-activity-card={row.activity?.kind} data-state={state}
    className={cn("group/card w-[min(560px,100%)] min-w-0 overflow-hidden rounded-lg border bg-card font-sans", state === "error" && "border-destructive/35")}>
    <div className="px-3.5 pt-2.5 pb-3">
      <div className="flex min-w-0 items-center gap-2 text-[12px] text-muted-foreground">
        <span aria-hidden="true" className={cn("grid size-4 shrink-0 place-items-center [&_svg]:size-3.5", state === "error" && "text-destructive")}><Icon /></span>
        <span id={headId} className={cn("min-w-0 flex-1 truncate", state === "error" && "text-destructive", state === "running" && "shimmer")}>{head}</span>
        {state === "running" && <span className="sr-only">{t("chat:trace.running")}</span>}
        {state === "error" && <span className="sr-only">{t("chat:trace.failed")}</span>}
        {time && <span className="shrink-0 tabular-nums">{time}</span>}
        <button type="button" data-press="icon" aria-label={t("card.raw")} title={rawOpen ? t("card.rawHide") : t("card.raw")} aria-expanded={rawOpen} onClick={() => onRawOpen(!rawOpen)}
          className={cn("-my-1 grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground transition-[--fade,scale] hover:bg-foreground/[0.06] hover:text-foreground",
            "focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none pointer-coarse:size-9 pointer-coarse:-my-2.5",
            "fade-0 group-hover/card:fade-100 hover:fade-100 focus-visible:fade-100 pointer-coarse:fade-100 [@media(hover:none)]:fade-100",
            rawOpen && "bg-foreground/[0.06] fade-100")}>
          <BracesIcon className="size-3.5" aria-hidden="true" /></button>
      </div>
      {children}
      {state === "unknown" && <p className="m-0 mt-2 text-[12px] text-muted-foreground">{t("card.unknown")}</p>}
    </div>
    {footer && state === "done" && <div className="flex min-w-0 items-center gap-2 border-t px-3.5 py-2 text-[12px] text-muted-foreground">{footer}</div>}
    <Collapsible open={rawOpen}><CollapsibleContent><RawPanel rows={[row]} framed /></CollapsibleContent></Collapsible>
  </section>;
}

function Reason({ row }: { row: ToolRow }) {
  return row.result?.reason ? <p className="m-0 mt-1.5 text-[12.5px] text-destructive [overflow-wrap:anywhere]">{row.result.reason}</p> : null;
}
const CHANNELS = ["telegram", "imessage", "web"] as const;

function PermissionCard({ row, state, raw }: CardProps & { row: ToolRow & { activity: Extract<ToolActivity, { kind: "request_permission" }> } }) {
  const { t } = useTranslation("activity");
  const activity = row.activity;
  const status = row.result?.outcome?.status;
  const footer = status === "pending" ? <span>{t("card.permissionPending")}</span> : status === "already_allowed" ? <span>{t("card.permissionAllowed")}</span> : undefined;
  return <Card row={row} state={state} head={t(HEADS.permission[state])} {...raw} footer={footer}>
    <p className="m-0 mt-1.5 flex min-w-0 items-center gap-1.5 text-[13px] text-foreground">
      <span className="shrink-0 rounded-md border px-1.5 text-[11px] text-muted-foreground">{t(ACCESS[activity.access])}</span>
      <span className="min-w-0 truncate font-mono text-[12.5px]" title={activity.path}>{activity.path}</span></p>
    {state === "error" ? <Reason row={row} /> : <Quote text={`“${activity.reason}”`} lines={3} />}
  </Card>;
}

function CredentialCard({ row, state, raw }: CardProps & { row: ToolRow & { activity: Extract<ToolActivity, { kind: "request_credential" }> } }) {
  const { t } = useTranslation("activity");
  const activity = row.activity;
  const channel = row.result?.outcome?.channel;
  const named = channel && (CHANNELS as readonly string[]).includes(channel) ? t(`card.via.${channel as (typeof CHANNELS)[number]}`) : channel;
  const footer = state === "done" ? <span>{named ? `${t("card.askedOn", { channel: named })} · ` : ""}{t("card.credentialNote")}</span> : undefined;
  return <Card row={row} state={state} head={t(HEADS.credential[state])} {...raw} footer={footer}>
    <p className="m-0 mt-1.5 font-mono text-[13px] text-foreground [overflow-wrap:anywhere]">{activity.name}</p>
    {state === "error" ? <Reason row={row} /> : <Quote text={activity.purpose} lines={2} />}
  </Card>;
}

interface CardProps { row: ToolRow; state: CallState; raw: { rawOpen: boolean; onRawOpen: (open: boolean) => void } }

/** A request's card. Null for any other call. */
export const ActivityCard = memo(function ActivityCard({ row, running, rawOpen, onRawOpen }: { row: ToolRow; running: boolean; rawOpen: boolean; onRawOpen: (open: boolean) => void }) {
  const activity = knownActivity(row), props = { state: stateOf(row, running), raw: { rawOpen, onRawOpen } };
  if (activity?.kind === "request_permission") return <PermissionCard row={{ ...row, activity }} {...props} />;
  return activity?.kind === "request_credential" ? <CredentialCard row={{ ...row, activity }} {...props} /> : null;
});
