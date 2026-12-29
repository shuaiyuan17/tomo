import { Cloud, SquareTerminal } from "lucide-react";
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
  return <Cloud data-cloud role="img" aria-label={title} className={cn("inline size-[12px] shrink-0 align-[-1px]", className)} strokeWidth={2}><title>{title}</title></Cloud>;
}

/** The terminal before an agent CLI task's name: it runs in another vendor's CLI on this machine, its quota there unknown to Tomo. */
export function AgentMark({ agent, className }: { agent: string; className?: string }) {
  const { t } = useTranslation("tasks");
  const title = `${t("subsession.agentCli", { agent })} · ${t("subsession.agentQuota", { agent })}`;
  return <SquareTerminal data-agent-cli role="img" aria-label={title} className={cn("inline size-[12px] shrink-0 align-[-1px]", className)} strokeWidth={2}><title>{title}</title></SquareTerminal>;
}

/** What names an agent CLI task's model: the agent, then the model it was given (when one was). */
export function agentModelLabel(agent: string, model?: string): string {
  return model ? `${agent} ${modelLabel(model)}` : agent;
}

/**
 * A small, quiet badge naming a subagent's model; nothing when unknown.
 * `cloud`: a cloud task (a cloud before the name). `agent`: an agent CLI task
 * (a terminal and the agent's label before the name).
 */
export function ModelBadge({ model, className, cloud, agent }: { model?: string; className?: string; cloud?: { spentUsd?: number; budgetUsd?: number }; agent?: string }) {
  if (!model && !cloud && !agent) return null;
  return <Badge variant="outline" title={model}
    className={cn("ml-1 h-4 gap-0.5 rounded-[6px] border-transparent bg-foreground/[0.06] px-1 align-[1px] text-[10.5px] leading-none font-normal text-muted-foreground", className)}>
    {cloud && <CloudMark {...cloud} className="size-[10px]" />}{agent && <AgentMark agent={agent} className="size-[10px]" />}
    {agent ? agentModelLabel(agent, model) : model ? modelLabel(model) : null}</Badge>;
}
