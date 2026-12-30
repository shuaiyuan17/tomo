import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check, Minus } from "lucide-react";
import type { WebDecision } from "../../src/web/protocol.js";
import { Reveal } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { channelLabel } from "./message-meta.js";
import { useTranslation } from "./i18n/index.js";

/** Sends the pick; rejects when it did not get through. */
export type ChooseOption = (decision: WebDecision, option: number) => Promise<void>;

/**
 * A question Tomo put to the owner, in place of its numbered text: the words,
 * and under them the options, a row each. Settled, the chosen row stays where
 * it was with a check, or one quiet line says how else it ended; either opens
 * again to what the options were. The options are Tomo's words, shown as
 * plain text; what the page itself says is never one of the rows.
 */
export function Question({ decision, onChoose }: { decision: WebDecision; onChoose: ChooseOption }) {
  const { t } = useTranslation("chat");
  const { question, task } = decision;
  return <>
    <div className="markdown reading">
      {task && <p className="text-meta text-muted-foreground" data-slot="question-task">{t("question.task", { title: task.title })}</p>}
      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]" data-slot="question">{question}</p>
    </div>
    <Options decision={decision} onChoose={onChoose} /></>;
}

function Options({ decision, onChoose }: { decision: WebDecision; onChoose: ChooseOption }) {
  const { t } = useTranslation("chat");
  /** Shown as picked from the press on; the server's word replaces it. */
  const [chosen, setChosen] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [unfolded, setUnfolded] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  const settled = decision.state !== "open";
  const picked = decision.state === "picked" ? decision.picked?.[0] : settled ? undefined : chosen ?? undefined;
  const open = !settled && chosen === null;
  const focused = useRef(false);
  // Settled from elsewhere under the reader's focus: it stays on the question, on the line that is left.
  useLayoutEffect(() => {
    if (open || !focused.current) return;
    // By its place: a row on its way out is still there.
    const line = group.current?.querySelector<HTMLElement>(picked !== undefined ? `[data-option="${picked}"]` : "[data-answer=none]");
    if (line && document.activeElement !== line) line.focus({ preventScroll: true });
  }, [open, picked]);

  const choose = async (option: number) => {
    setChosen(option); setFailed(false); setUnfolded(false);
    try { await onChoose(decision, option); } catch { setFailed(true); }
    setChosen(null);
  };
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!open || !step || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-option]")];
    const at = rows.findIndex((row) => row === document.activeElement);
    if (at < 0) return;
    event.preventDefault();
    rows[(at + step + rows.length) % rows.length]!.focus();
  };
  /** It was open here: how it ended is said, wherever that was and wherever the reader is. */
  const [seenOpen, setSeenOpen] = useState(!settled);
  if (!settled && !seenOpen) setSeenOpen(true);
  const toggle = () => setUnfolded((value) => !value);
  const via = decision.state === "picked" && decision.answeredOn && decision.answeredOn !== "web" ? channelLabel(decision.answeredOn) : undefined;

  const ended = decision.state === "typed" ? t("question.typed") : t("question.withdrawn");
  const outcome = picked === undefined ? ended : `${decision.options[picked]?.label ?? ""}${t("question.chosen")}${via ? t("question.via", { channel: via }) : ""}`;

  return <div ref={group} role="group" aria-label={decision.question} data-slot="question-options" data-state={open ? "open" : picked !== undefined ? "picked" : decision.state}
    onKeyDown={move} onFocus={() => { focused.current = true; }} onBlur={(event) => { if (event.relatedTarget) focused.current = false; }}
    className="mt-1 flex w-fit max-w-[min(34rem,100%)] min-w-[min(22rem,100%)] flex-col max-phone:w-full max-phone:max-w-none">
    {decision.options.map((option, i) => {
      const mine = picked === i;
      return <Reveal key={i} open={open || unfolded || mine} className={open ? "pb-1" : "pb-0.5"}>
        <button type="button" data-option={i} data-answer={mine ? "option" : undefined} data-press={open ? "row" : undefined}
          disabled={!open && !mine} aria-expanded={mine ? unfolded : undefined} onClick={() => { if (open) void choose(i); else toggle(); }}
          className={cn("flex w-full items-start gap-2.5 rounded-xl text-left text-body transition-[background-color,color,padding] duration-(--motion-move) ease-(--ease-soft) focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            open ? "min-h-11 bg-well px-3 py-2.5 hover:bg-fill" : "py-0.5", !open && !mine && "text-muted-foreground")}>
          <Ring mark={mine ? "check" : undefined} />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <span className={cn(open && "font-medium")}>{option.label}</span>
            {mine && <span className="sr-only">{t("question.chosen")}</span>}
            {mine && via && <span className="text-meta text-muted-foreground">{t("question.via", { channel: via })}</span>}
            {open && decision.recommended === i && <span className="ml-2 text-micro text-primary">{t("question.recommended")}</span>}
            {option.detail && <Reveal open={open || unfolded}><span className="block text-meta leading-normal text-muted-foreground">{option.detail}</span></Reveal>}
          </span>
        </button></Reveal>;
    })}
    <Reveal open={settled && picked === undefined}>
      <button type="button" data-answer="none" aria-expanded={unfolded} onClick={toggle}
        className="flex items-start gap-2.5 rounded-xl py-0.5 text-left text-body text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
        <Ring mark="minus" />{ended}</button></Reveal>
    {/* Always there, so a screen reader hears what comes into it. */}
    <div role="status">{failed && open && <p className="m-0 pt-0.5 text-meta text-destructive">{t("question.failed")}</p>}
      {settled && seenOpen && <span className="sr-only">{outcome}</span>}</div>
  </div>;
}

function Ring({ mark }: { mark?: "check" | "minus" | undefined }) {
  // Level with the first line of a label of any length.
  return <span aria-hidden="true" className="flex h-[1lh] shrink-0 items-center"><span className={cn("grid size-[15px] shrink-0 place-items-center rounded-full border-[1.5px] transition-colors duration-(--motion-quick)",
    mark === "check" ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/55 text-muted-foreground")}>
    {mark === "check" ? <Check className="size-2.5" strokeWidth={3} /> : mark === "minus" && <Minus className="size-2.5" strokeWidth={2.5} />}</span></span>;
}
