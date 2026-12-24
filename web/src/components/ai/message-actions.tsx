/*!
 * Adapted from AI Elements `message.tsx` (https://github.com/vercel/ai-elements),
 * Copyright 2023 Vercel, Inc., licensed under the Apache License, Version 2.0
 * (http://www.apache.org/licenses/LICENSE-2.0; full text in web/public/THIRD_PARTY_LICENSES.txt, shipped as dist/web-assets/THIRD_PARTY_LICENSES.txt).
 * Modified for tomo.
 * Changes: only MessageActions / MessageAction are kept, with a native
 * `title` instead of the Tooltip (one less overlay); the reaction picker and
 * the reaction pills are tomo's own (iMessage-style tapbacks); paper-palette
 * styling.
 */
import { useEffect, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { CheckIcon, CopyIcon, Reply, SmilePlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { IconSwap } from "@/components/ui/icon-swap";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { WebReaction } from "../../../../src/web/protocol.js";
import { REACTIONS, type ShownReaction } from "../../reactions.js";
import { quoteWords } from "../../quote-words.js";
import { Trans, useTranslation } from "../../i18n/index.js";
import { MOTION_MS, useAppeared, useExiting } from "../../motion.js";
import { channelLabel, dayLabel, differentDay, messageDateTime, messageTime } from "../../message-meta.js";

// i18n-dynamic: chat:reaction.who.*

/**
 * A message's actions: quiet until the message is hovered or holds focus (the
 * article carries `group/message`). An open picker keeps them up. Where there is
 * no hover a held finger opens the message's menu instead (message-menu.tsx), and
 * these are there for a screen reader and the keyboard only (styles.css).
 */
export function MessageActions({ className, children, ...props }: ComponentProps<"div">) {
  return <div role="toolbar" aria-orientation="horizontal" data-slot="message-actions"
    className={cn("flex items-center gap-0.5 fade-0 transition-[--fade] duration-150 group-hover/message:fade-100 group-focus-within/message:fade-100 has-[[data-state=open]]:fade-100",
      className)} {...props}>{children}</div>;
}

function MessageAction({ label, className, children, ...props }: ComponentProps<typeof Button> & { label: string }) {
  return <Tip label={label}>
    <Button type="button" variant="ghost" size="icon" aria-label={label}
      className={cn("size-7 rounded-lg text-muted-foreground hover:text-foreground [&_svg:not([class*='size-'])]:size-[15px]", className)} {...props}>{children}</Button>
  </Tip>;
}

export function ReplyAction({ onReply }: { onReply: () => void }) {
  const { t } = useTranslation("chat");
  return <MessageAction label={t("actions.reply")} onClick={onReply}><Reply strokeWidth={1.75} /></MessageAction>;
}

export function CopyAction({ text }: { text: string }) {
  const { t } = useTranslation("chat");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  if (!text || !navigator.clipboard?.writeText) return null;
  return <>
    <MessageAction label={copied ? t("actions.copied") : t("actions.copy")} onClick={() => { navigator.clipboard.writeText(text).then(() => setCopied(true), () => {}); }}>
      <IconSwap swap={copied ? "copied" : "copy"}>{copied ? <CheckIcon strokeWidth={2} /> : <CopyIcon strokeWidth={1.75} />}</IconSwap></MessageAction>
    <span aria-live="polite" className="sr-only">{copied ? t("actions.copied") : ""}</span>
  </>;
}

/** The six tapbacks in a pill; the owner's current one is marked (and choosing it again does nothing). */
export function ReactAction({ current, onReact }: { current?: WebReaction; onReact: (kind: WebReaction) => void }) {
  const { t } = useTranslation("chat");
  const [open, setOpen] = useState(false);
  // Non-modal: a modal Radix overlay injects a <style> tag the CSP refuses.
  return <Popover open={open} onOpenChange={setOpen} modal={false}>
    <Tip label={t("actions.react")}>
      <span className="inline-flex">
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" size="icon" aria-label={t("actions.react")}
            className="size-7 rounded-lg text-muted-foreground hover:text-foreground [&_svg:not([class*='size-'])]:size-[15px]">
            <SmilePlus strokeWidth={1.75} />
          </Button>
        </PopoverTrigger>
      </span>
    </Tip>
    <PopoverContent side="top" align="end" sideOffset={6} collisionPadding={12} aria-label={t("actions.reactions")}
      className="flex w-auto items-center gap-0.5 rounded-full p-1 shadow-lg">
      {REACTIONS.map((reaction) => <Tip key={reaction.kind} label={reaction.label} side="top">
        <button type="button" aria-label={reaction.label}
          aria-pressed={current === reaction.kind}
          onClick={() => { setOpen(false); if (current !== reaction.kind) onReact(reaction.kind); }}
          className={cn("grid size-9 place-items-center rounded-full text-[19px] leading-none transition-[background-color,scale] duration-150 ease-[cubic-bezier(0.34,1.56,0.64,1)] hover:scale-[1.18] hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none active:scale-95",
            current === reaction.kind && "bg-primary/15 hover:bg-primary/20")}>
          <span aria-hidden="true">{reaction.emoji}</span></button>
      </Tip>)}
    </PopoverContent>
  </Popover>;
}

/** Each pill's key: who and which, counted when two people chose the same one. */
function pillKeys(reactions: readonly ShownReaction[]): Array<{ shown: ShownReaction; key: string }> {
  const seen = new Map<string, number>();
  return reactions.map((shown) => {
    const base = `${shown.from}:${shown.reaction.kind}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return { shown, key: n ? `${base}:${n}` : base };
  });
}
const pillKey = (pill: { key: string }) => pill.key;

const WHO = { you: "reaction.who.you", agent: null, participant: "reaction.who.participant" } as const satisfies Record<ShownReaction["from"], string | null>;

/** Tapbacks on a message, as small pills tucked under its corner. */
export function ReactionPills({ reactions, agent, className }: { reactions: readonly ShownReaction[]; agent: string; className?: string }) {
  const { t } = useTranslation("chat");
  // Only a reaction added while the message is on screen pops in (none on load), and only for as long as
  // the pop lasts: a page shown again later (back from the Study) does not replay it.
  const fresh = useAppeared(reactions.map((r) => `${r.from}:${r.reaction.kind}`), "reactions", true, { anywhere: true });
  // One taken back (or changed for another) fades out where it was, rather than vanishing.
  const pills = useExiting(useMemo(() => pillKeys(reactions), [reactions]), pillKey, MOTION_MS.quick);
  if (!pills.length) return null;
  return <div data-slot="reactions" className={cn("flex flex-wrap gap-1", className)}>
    {pills.map(({ item: { shown, key: pill }, exiting }) => {
      const key = WHO[shown.from];
      const who = key ? t(key) : agent;
      const sentence = t("reaction.sentence", { who, verb: shown.reaction.verb, target: t("reaction.this") }).replace(/<\/?who>/g, "");
      // A recorded tapback's own time and channel: its line is not shown, so the pill says them (in its label,
      // and as a quiet word beside the emoji on hover, on focus, or when the message is tapped on a touch screen).
      // The day too when it is not today ("Yesterday", "Sat, Nov 8"): the label is all a screen reader gets.
      const when = shown.at === undefined ? undefined
        : [differentDay(shown.at, Date.now()) ? dayLabel(shown.at) : "", messageTime(shown.at), channelLabel(shown.channel)].filter(Boolean).join(" · ");
      const said = when ? t("reaction.stamped", { sentence, when }) : sentence;
      const label = shown.pending ? t("reaction.sending", { sentence: said }) : said;
      const reactionKey = `${shown.from}:${shown.reaction.kind}`;
      return <span key={pill} role={exiting ? undefined : "img"} aria-label={exiting ? undefined : label} aria-hidden={exiting || undefined} title={label}
        className={cn(exiting ? "motion-pop-out" : fresh.has(reactionKey) && "motion-enter", "inline-flex h-6 min-w-6 max-w-full items-center justify-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--foreground)_8%,var(--background))] px-1.5 text-[13px] leading-none ring-2 ring-background",
          shown.from === "agent" && "bg-[color-mix(in_srgb,var(--primary)_12%,var(--background))]", shown.pending && "opacity-60")}>
        <span aria-hidden="true" className="shrink-0">{shown.reaction.emoji}</span>
        {shown.from === "agent" && <span aria-hidden="true" className="min-w-0 truncate font-sans text-[11px] font-medium text-muted-foreground">{agent}</span>}
        {when && <time aria-hidden="true" data-slot="reaction-when" dateTime={new Date(shown.at!).toISOString()} title={messageDateTime(shown.at!)}
          className="hidden min-w-0 truncate font-sans text-[11px] text-muted-foreground tabular-nums group-hover/message:inline group-focus-within/message:inline">{when}</time>}
      </span>;
    })}
  </div>;
}

/** A tapback record in the conversation: one quiet line, not a bubble. */
export function TapbackLine({ who, reaction, quote, meta, onQuote }:
  { who: string; reaction: ShownReaction["reaction"]; quote?: string | null; meta?: ReactNode; onQuote?: () => void }) {
  const { t } = useTranslation("chat");
  const quoted = quote ? t("reaction.quote", { quote: quoteWords(quote) }) : t("reaction.earlier");
  const text = <><span aria-hidden="true" className="mr-1.5 text-[14px]">{reaction.emoji}</span>
    <Trans t={t} ns="chat" i18nKey="reaction.sentence" values={{ who, verb: reaction.verb, target: quoted }} components={{ who: <span className="font-medium text-foreground/80" /> }} /></>;
  return <div className="flex min-w-0 items-baseline gap-3 text-[12px] text-muted-foreground">
    {onQuote
      ? <button type="button" onClick={onQuote} title={t("reaction.showOriginal")} className="min-w-0 truncate rounded-md text-left transition-colors hover:text-foreground">{text}</button>
      : <span className="min-w-0 truncate">{text}</span>}
    {meta}
  </div>;
}
