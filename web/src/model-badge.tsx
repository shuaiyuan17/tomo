import { Cloud } from "lucide-react";
import { useTranslation } from "./i18n/index.js";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { modelLabel } from "./tasks.js";

/** The cloud next to a task's model: it runs in Anthropic's cloud (Claude Managed Agents), not on this machine. */
export function CloudMark({ spentUsd, budgetUsd, className }: { spentUsd?: number; budgetUsd?: number; className?: string }) {
  const { t } = useTranslation("tasks");
  // On hover: where it runs, and what it has spent of its cap.
  const where = t("subsession.cloud");
  const usd = (n: number) => `$${n.toFixed(2)}`;
  // The spend is said even when the cap isn't known.
  const spend = spentUsd === undefined ? undefined
    : budgetUsd === undefined ? t("subsession.cloudSpent", { spent: usd(spentUsd) })
    : t("subsession.cloudSpend", { spent: usd(spentUsd), budget: usd(budgetUsd) });
  const title = spend ? `${where} · ${spend}` : where;
  return <Cloud data-cloud role="img" aria-label={title} className={cn("inline size-3 shrink-0 align-[-1px]", className)} strokeWidth={2}><title>{title}</title></Cloud>;
}

/** A small, quiet badge naming a subagent's model; nothing when unknown. `cloud`: a cloud task (a cloud before the name). */
export function ModelBadge({ model, className, cloud }: { model?: string; className?: string; cloud?: { spentUsd?: number; budgetUsd?: number } }) {
  if (!model && !cloud) return null;
  return <Badge variant="outline" title={model}
    className={cn("ml-1 h-4 gap-0.5 rounded-[5px] border-border/80 px-1 align-[1px] text-[10.5px] leading-none font-normal text-muted-foreground", className)}>
    {cloud && <CloudMark {...cloud} className="size-2.5" />}{model ? modelLabel(model) : null}</Badge>;
}
