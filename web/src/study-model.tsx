import { useEffect, useRef, useState, type FormEvent } from "react";
import { AlertCircle, Check, Cpu, MessageSquare } from "lucide-react";
import type { WebModelChangeResult, WebModelView, WebSession } from "../../src/web/protocol.js";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useAgentName } from "./agent-name.js";
import { effortText, modelErrorText, pickTarget, spaceChoices, switchCopy, type ModelTarget } from "./model-picker.js";
import { useResource } from "./study-data.js";
import { reducedMotion, useWaitShown } from "./motion.js";
import { useTranslation } from "./i18n/index.js";
import { useModelSwitch } from "./use-model-switch.js";
import { Empty, gutter, meta, panel, row, SectionHeading, Status, type Mutator } from "./study-ui.js";

const formButton = "h-8 rounded-lg px-3 text-[13px] max-phone:h-9";

/**
 * The selected conversation's model, and (the owner's conversation and spaces) a switch:
 * pick a listed model or type an id, confirm, and the next message runs on
 * it. The confirm is inline, not a Radix dialog: a modal overlay injects a
 * style the CSP refuses.
 */
export function ModelPage({ session, reload, mutator }: { session?: WebSession; reload: number; mutator: Mutator }) {
  const agent = useAgentName();
  const { t } = useTranslation(["model", "common", "study"]);
  const [resource, refetch] = useResource<WebModelView>(session ? `/models?session=${encodeURIComponent(session.id)}` : null, reload);
  const [target, setTarget] = useState<ModelTarget | null>(null);
  const [draft, setDraft] = useState("");
  const [result, setResult] = useState<WebModelChangeResult | null>(null);
  const confirmCard = useRef<HTMLElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  // A view still loaded for the previously selected conversation is not shown as this one's.
  const view = resource.state === "ready" && resource.value.sessionId === session?.id ? resource.value : undefined;
  const { save, busy, error, clearError } = useModelSwitch(view, mutator.bootstrap, mutator.refresh, refetch);
  useEffect(() => { setTarget(null); setResult(null); clearError(); setDraft(""); }, [session?.id, clearError]);
  useEffect(() => {
    if (!target) return;
    confirmCard.current?.scrollIntoView?.({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
    confirmButton.current?.focus({ preventScroll: true });
  }, [target]);
  // Loading, or still the previously selected conversation's view: the page fades in once a skeleton had shown.
  const fade = useWaitShown(!!session && (resource.state === "loading" || (resource.state === "ready" && resource.value.sessionId !== session.id)));
  if (!session) return <Empty icon={<MessageSquare strokeWidth={1.75} />}>{t("study:chooseConversation")}</Empty>;
  if (!view) return <Status resource={resource.state === "ready" ? { state: "loading" } : resource} />;
  const canSwitch = view.writable && mutator.live && !!mutator.bootstrap;
  const commit = async (next: ModelTarget) => {
    const value = await save(next);
    if (value) { setResult(value); setTarget(null); setDraft(""); }
  };
  const space = session.kind === "space";
  const choices = space ? spaceChoices(view) : view.options.map(({ id, label }): ModelTarget & { active: boolean } => ({ id, label, active: id === view.model.id }));
  const choose = (next: ModelTarget) => {
    setResult(null); clearError();
    // Only whether a space follows the default changes: nothing to weigh, so nothing to confirm.
    if (space && next.id === view.model.id) void commit(next); else setTarget(next);
  };
  const cancel = () => { if (!busy) { setTarget(null); clearError(); } };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const next = pickTarget(view, draft);
    if (next) choose(next);
  };
  const copy = target ? switchCopy(view.model, target) : undefined;
  const note = "mt-2 mb-0 text-[13px] leading-5 text-muted-foreground";
  return <div className={cn("space-y-[22px]", fade && "motion-fade")}>
    <section className={gutter} aria-label={t("current", { title: session.title })}>
      <p className="m-0 truncate text-[13px] leading-5 text-muted-foreground">{session.title}</p>
      <p className="mt-1.5 mb-0 font-serif text-[28px] leading-[1.15] tracking-[-0.3px] [overflow-wrap:anywhere]">{view.model.label}</p>
      <p className="mt-1 mb-0 font-mono text-[12px] leading-[18px] text-muted-foreground [overflow-wrap:anywhere]">{view.model.id}</p>
      <p className="mt-3 mb-0 text-[13px] leading-5 text-muted-foreground">{view.overridden
        ? t("overridden", { model: view.defaultModel.label })
        : t("default")}</p>
      <Tip label={t("effortTitle")} align="start"><p className="m-0 w-fit text-[13px] leading-5 text-muted-foreground">{t("effortLine", { effort: effortText(view.effort) })}</p></Tip>
      {view.busy && view.writable && <p className={note}>{t("busy", { agent })}</p>}
      {!view.writable && <p className={note}>{t("readOnly")}</p>}
      {view.writable && !mutator.live && <p className={note}>{t("offline")}</p>}
      {/* With the model unchanged, the line above already says whether it follows the default. */}
      {result && !(result.status === "switched" && result.model.id === result.previous.id) && <p className="mt-3 mb-0 flex items-start gap-1.5 text-[13px] leading-5" role="status">
        {result.status === "switched" && <Check className="mt-[3px] size-3.5 shrink-0 text-primary" strokeWidth={2.25} aria-hidden="true" />}
        <span>{result.status === "switched"
          ? t("switched", { from: result.previous.label, to: result.model.label })
          : t("unchanged", { model: result.model.label })}</span></p>}
      {error !== null && !target && <p className="mt-3 mb-0 text-[13px] leading-5 text-destructive" role="alert">{modelErrorText(error, agent)}</p>}
    </section>

    {target && copy && <section ref={confirmCard} role="group" aria-labelledby="model-confirm-title" className={cn(panel, "motion-enter px-3 py-3.5")}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); cancel(); } }}>
      <h2 id="model-confirm-title" className="m-0 text-[15px] leading-6 font-semibold">{copy.title}</h2>
      <p className="mt-1 mb-3 text-[13px] leading-relaxed text-muted-foreground">{copy.body}</p>
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[13px] leading-5">
        <dt className="text-muted-foreground">{t("from")}</dt><dd className="m-0">{view.model.label} <span className="font-mono text-[12px] text-muted-foreground [overflow-wrap:anywhere]">{view.model.id}</span></dd>
        <dt className="text-muted-foreground">{t("to")}</dt><dd className="m-0">{target.label === target.id ? <span className="font-mono text-[12px] [overflow-wrap:anywhere]">{target.id}</span>
          : <><span className="font-medium">{target.label}</span> <span className="font-mono text-[12px] text-muted-foreground [overflow-wrap:anywhere]">{target.id}</span></>}</dd>
      </dl>
      {error !== null && <p role="alert" className="mt-3 mb-0 flex items-start gap-1.5 text-[13px] leading-5 text-destructive"><AlertCircle className="mt-[3px] size-3.5 shrink-0" strokeWidth={2} aria-hidden="true" /><span>{modelErrorText(error, agent)}</span></p>}
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="ghost" className={cn(formButton, "hover:bg-foreground/[0.07] dark:hover:bg-foreground/[0.07]")} disabled={busy} onClick={cancel}>{t("common:action.cancel")}</Button>
        <Button ref={confirmButton} className={formButton} disabled={busy || error !== null || !canSwitch} onClick={() => void commit(target)}>{busy ? t("switching") : t("switch")}</Button>
      </div>
    </section>}

    <section aria-labelledby="model-options">
      <SectionHeading id="model-options">{t("options")}</SectionHeading>
      <ul className="m-0 list-none p-0">{choices.map(({ active, ...choice }) => {
        const aliases = view.options.find((option) => option.id === choice.id)?.aliases ?? [];
        const caption = choice.follow ? choice.label : aliases.join(" · ");
        return <li key={choice.follow ? "default" : choice.id} className="flex min-w-0">
          <button type="button" data-press="row" disabled={!canSwitch || active || busy} aria-current={active ? "true" : undefined}
            onClick={() => choose(choice)}
            className={cn(row, "grid min-w-0 flex-1 grid-cols-[18px_minmax(0,1fr)_auto] items-start gap-x-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset enabled:cursor-pointer enabled:hover:bg-foreground/[0.05] disabled:cursor-default")}>
            {/* A ring where a click chooses; where nothing can be chosen, only the current one is marked. */}
            <span aria-hidden="true" className={cn("mt-px grid size-[18px] place-items-center rounded-full", active ? "bg-primary text-primary-foreground" : view.writable && "border-[1.5px] border-muted-foreground/45")}>
              {active && <Check className="size-3" strokeWidth={3} />}</span>
            <span className="min-w-0">
              <span className={cn("block truncate text-[13px] leading-5", active && "font-medium")}>{choice.follow ? t("follow") : choice.label}</span>
              {caption && <span className={cn(meta, "block truncate")}>{caption}</span>}
              <span className={cn(meta, "block truncate font-mono @min-[520px]/study:hidden")}>{choice.id}</span>
            </span>
            <span className="self-center font-mono text-[12px] text-muted-foreground @max-[519px]/study:hidden">{choice.id}</span>
            {active && <span className="sr-only">{t("active")}</span>}
          </button></li>;
      })}</ul>
    </section>

    {view.writable && <form onSubmit={submit}>
      <label htmlFor="model-other" className={cn(gutter, "mb-1.5 block text-[12px] leading-[18px] font-medium text-muted-foreground")}>{t("other")}</label>
      <div className={cn(gutter, "flex max-w-[560px] gap-2")}>
        {/* text-base below md: a focused input under 16px makes iOS Safari zoom the page. */}
        <InputGroup className="flex-1 shadow-none">
          <InputGroupAddon align="inline-start"><Cpu strokeWidth={1.75} aria-hidden="true" /></InputGroupAddon>
          <InputGroupInput id="model-other" value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={200} autoComplete="off" spellCheck={false}
            placeholder={t("otherPlaceholder")} disabled={!canSwitch || busy} className="px-2 font-mono" />
        </InputGroup>
        <Button type="submit" variant="ghost" className="h-10 rounded-xl bg-foreground/[0.07] px-4 hover:bg-foreground/[0.11] dark:hover:bg-foreground/[0.11]" disabled={!canSwitch || busy || !draft.trim()}>{t("switchOther")}</Button>
      </div>
      <p className={cn(meta, gutter, "mt-2 mb-0")}>{t("otherHint")}</p>
    </form>}
  </div>;
}
