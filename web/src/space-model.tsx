import { useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import type { WebModelView, WebSession } from "../../src/web/protocol.js";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useAgentName } from "./agent-name.js";
import { useTranslation } from "./i18n/index.js";
import { modelErrorText, spaceChoices, switchCopy, type ModelTarget } from "./model-picker.js";
import type { Resource } from "./study-data.js";
import { modelLabel } from "./tasks.js";
import { useModelSwitch } from "./use-model-switch.js";
import type { WebStore } from "./use-web.js";
import { useWebSelector } from "./use-web.js";

const formButton = "h-8 rounded-lg text-[12px] max-phone:h-9";

/** A space's model, from its menu: pick one, confirm as on the Study's Model page, and the next message runs on it. */
export function SpaceModel({ store, space, resource, refetch, onDone }: { store: WebStore; space: WebSession; resource: Resource<WebModelView>; refetch: () => void; onDone: () => void }) {
  const { t } = useTranslation(["model", "common"]);
  const agent = useAgentName();
  const bootstrap = useWebSelector(store, (s) => s.bootstrap);
  const view = resource.state === "ready" ? resource.value : undefined;
  const { save, busy, error, clearError } = useModelSwitch(view, bootstrap, store.refreshBootstrap, refetch);
  const [target, setTarget] = useState<ModelTarget | null>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (target) confirmButton.current?.focus({ preventScroll: true }); }, [target]);
  if (!view) return <p role={resource.state === "error" ? "alert" : "status"} className="m-0 px-2 py-1.5 text-muted-foreground">
    {resource.state === "error" ? modelErrorText(resource.code, agent) : t("common:state.loading")}</p>;
  const commit = async (next: ModelTarget) => { if (await save(next)) onDone(); };
  // Only whether it follows the default changes: nothing to weigh, so nothing to confirm.
  const choose = (next: ModelTarget) => { clearError(); if (next.id === view.model.id) void commit(next); else setTarget(next); };
  const failed = error !== null && <p role="alert" className="m-0 text-[12px] leading-relaxed text-destructive">{modelErrorText(error, agent)}</p>;

  if (target) {
    const copy = switchCopy(view.model, target);
    return <div role="group" aria-labelledby="space-model-confirm" className="flex flex-col gap-2.5 p-2">
      <p id="space-model-confirm" className="m-0 font-medium">{copy.title}</p>
      <p className="m-0 text-[12px] leading-relaxed text-muted-foreground">{copy.body}</p>
      {failed}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" className={formButton} disabled={busy} onClick={() => { clearError(); setTarget(null); }}>{t("common:action.cancel")}</Button>
        <Button ref={confirmButton} type="button" size="sm" className={formButton} disabled={busy || error !== null || !bootstrap} onClick={() => void commit(target)}>{busy ? t("switching") : t("switch")}</Button>
      </div>
    </div>;
  }
  return <div className="flex flex-col gap-1">
    <p id="space-model-title" className="m-0 px-2 pt-1 pb-0.5 font-medium">{t("current", { title: space.title })}</p>
    <ul aria-labelledby="space-model-title" className="m-0 flex list-none flex-col p-0">
      {spaceChoices(view).map((choice) => <li key={choice.follow ? "default" : choice.id}>
        <button type="button" data-press="row" disabled={choice.active || busy || !view.writable || !bootstrap} aria-current={choice.active ? "true" : undefined} onClick={() => choose(choice)}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left outline-hidden enabled:hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default max-phone:py-2.5 max-phone:text-[14px]">
          <span className="min-w-0 flex-1 truncate">{choice.follow ? t("follow") : choice.label}</span>
          {choice.follow && <span className="min-w-0 shrink truncate text-[12px] text-muted-foreground">{modelLabel(choice.id)}</span>}
          <Check aria-hidden="true" strokeWidth={2} className={cn("size-4 shrink-0 text-primary", !choice.active && "invisible")} />
        </button></li>)}
    </ul>
    {view.busy && <p className="m-0 px-2 pb-1 text-[12px] leading-relaxed text-muted-foreground">{t("busy", { agent })}</p>}
    {failed && <div className="px-2 pb-1">{failed}</div>}
  </div>;
}
