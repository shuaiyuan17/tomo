import { useEffect, useRef, useState, type FormEvent } from "react";
import { AlertCircle, Check, Cpu, MessageSquare } from "lucide-react";
import type { WebModelChangeResult, WebModelView, WebSession } from "../../src/web/protocol.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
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
import { card, Empty, meta, Status, type Mutator } from "./study-ui.js";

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
  return <div className={cn("space-y-5", fade && "motion-fade")}>
    <section className={cn(card, "px-6 py-5")} aria-labelledby="model-current">
      <p className="eyebrow" id="model-current">{t("current", { title: session.title })}</p>
      <p className="mt-2 mb-1 text-2xl">{view.model.label}</p>
      <p className="m-0 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{view.model.id}</p>
      <p className="mt-3 mb-0 text-[13px] text-muted-foreground">{view.overridden
        ? t("overridden", { model: view.defaultModel.label })
        : t("default")}</p>
      <Tip label={t("effortTitle")} align="start"><p className={cn(meta, "mt-2 mb-0 w-fit")}>{t("effortLine", { effort: effortText(view.effort) })}</p></Tip>
      {view.busy && view.writable && <p className={cn(meta, "mt-2 mb-0")}>{t("busy", { agent })}</p>}
      {!view.writable && <p className={cn(meta, "mt-2 mb-0")}>{t("readOnly")}</p>}
      {view.writable && !mutator.live && <p className={cn(meta, "mt-2 mb-0")}>{t("offline")}</p>}
      {/* With the model unchanged, the line above already says whether it follows the default. */}
      {result && !(result.status === "switched" && result.model.id === result.previous.id) && <p className="mt-3 mb-0 text-[13px]" role="status">{result.status === "switched"
        ? t("switched", { from: result.previous.label, to: result.model.label })
        : t("unchanged", { model: result.model.label })}</p>}
      {error !== null && !target && <p className="mt-3 mb-0 text-[13px] text-destructive" role="alert">{modelErrorText(error, agent)}</p>}
    </section>

    {target && copy && <section ref={confirmCard} role="group" aria-labelledby="model-confirm-title" className={cn(card, "motion-enter rounded-2xl px-6 py-5")}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); cancel(); } }}>
      <h2 id="model-confirm-title" className="mt-0 mb-2 font-serif text-[22px] leading-snug font-normal">{copy.title}</h2>
      <p className="mt-0 mb-3 text-[13px] leading-relaxed text-muted-foreground">{copy.body}</p>
      <dl className="m-0 grid grid-cols-[56px_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-xl bg-muted px-4 py-3 text-[13px]">
        <dt className={meta}>{t("from")}</dt><dd className="m-0">{view.model.label} <span className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{view.model.id}</span></dd>
        <dt className={meta}>{t("to")}</dt><dd className="m-0">{target.label === target.id ? <span className="font-mono text-xs [overflow-wrap:anywhere]">{target.id}</span>
          : <>{target.label} <span className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{target.id}</span></>}</dd>
      </dl>
      {error !== null && <Alert variant="destructive" className="mt-3"><AlertCircle aria-hidden="true" /><AlertDescription>{modelErrorText(error, agent)}</AlertDescription></Alert>}
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="outline" className="rounded-xl" disabled={busy} onClick={cancel}>{t("common:action.cancel")}</Button>
        <Button ref={confirmButton} className="rounded-xl" disabled={busy || error !== null || !canSwitch} onClick={() => void commit(target)}>{busy ? t("switching") : t("switch")}</Button>
      </div>
    </section>}

    <section className={cn(card, "px-6 py-5")} aria-labelledby="model-options">
      <p className="eyebrow mb-2" id="model-options">{t("options")}</p>
      <ul className="m-0 list-none divide-y p-0">{choices.map(({ active, ...choice }) => {
        const aliases = view.options.find((option) => option.id === choice.id)?.aliases ?? [];
        return <li key={choice.follow ? "default" : choice.id}>
          <button type="button" data-press="row" disabled={!canSwitch || active || busy} aria-current={active ? "true" : undefined}
            onClick={() => choose(choice)}
            className="grid w-full grid-cols-[minmax(0,1fr)_auto_20px] items-center gap-3 rounded-lg px-2 py-2.5 text-left text-[13px] enabled:hover:bg-foreground/[0.05] disabled:cursor-default max-phone:grid-cols-[minmax(0,1fr)_20px]">
            <span className="min-w-0"><span className="block truncate">{choice.follow ? t("follow") : choice.label}</span>
              <span className={meta}>{choice.follow ? choice.label : aliases.join(" · ")}</span></span>
            <span className="font-mono text-xs text-muted-foreground max-phone:hidden">{choice.id}</span>
            <span className="flex justify-end">{active && <Check className="size-4 text-primary" strokeWidth={2} aria-label={t("active")} />}</span>
          </button></li>;
      })}</ul>
      {view.writable && <form onSubmit={submit} className="mt-4 border-t pt-4">
        <label htmlFor="model-other" className="mb-1.5 block text-[13px]">{t("other")}</label>
        <div className="flex gap-2">
          {/* text-base below md: a focused input under 16px makes iOS Safari zoom the page. */}
          <InputGroup className="flex-1">
            <InputGroupAddon align="inline-start"><Cpu strokeWidth={1.75} aria-hidden="true" /></InputGroupAddon>
            <InputGroupInput id="model-other" value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={200} autoComplete="off" spellCheck={false}
              placeholder={t("otherPlaceholder")} disabled={!canSwitch || busy} className="px-2 font-mono" />
          </InputGroup>
          <Button type="submit" variant="outline" className="h-10 rounded-xl" disabled={!canSwitch || busy || !draft.trim()}>{t("switchOther")}</Button>
        </div>
        <p className={cn(meta, "mt-2 mb-0")}>{t("otherHint")}</p>
      </form>}
    </section>
  </div>;
}
