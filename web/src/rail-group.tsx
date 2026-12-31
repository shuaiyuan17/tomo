import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { useTranslation } from "./i18n/index.js";
import { formatNumber } from "./i18n/format.js";
import { useStoredFlag } from "./layers.js";
import { RAIL_HEADING } from "./rail-scroll.js";
import { StatusMark } from "./status-mark.js";

export type RailGroupId = "asking" | "working" | "done" | "scheduled";

/** Whether a group of the rail is closed, kept in this browser. Every group is open until closed by hand, and nothing else opens or closes one. */
export const useGroupClosed = (id: RailGroupId) => useStoredFlag(`tomo-tasks-closed-${id}`);

export interface GroupFold { closed: boolean; onClosed: (closed: boolean) => void; /** How many are in it, those in its own folds too. */ count: number }

/**
 * A group of the rail under its heading, which opens and closes it. Closed, the heading says how many are in
 * it; one whose tasks ask something of the owner (`asks`) says so with their mark and colour. The number is always
 * there for a screen reader. The heading is as tall open as closed, so only what is under it moves.
 */
export function FoldingGroup({ id, label, fold: { closed, onClosed, count }, asks, children }: { id: RailGroupId; label: string; fold: GroupFold; asks?: boolean; children: ReactNode }) {
  const { t } = useTranslation("tasks");
  return <Collapsible open={!closed} onOpenChange={(open) => onClosed(!open)}>
    <h3 className="m-0">
      <CollapsibleTrigger data-press="row" data-rail-toggle={id}
        className={cn(RAIL_HEADING, "my-0 flex w-full cursor-pointer min-h-7 items-center gap-2 rounded-md px-2.5 text-left transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-offset-0 max-phone:min-h-10")}>
        <span id={`rail-group-${id}`} data-rail-group className="min-w-0 truncate">{label}</span>
        <span className="sr-only">{t("groupCount", { count, n: formatNumber(count) })}</span>
        {closed && <span aria-hidden="true" data-rail-count className={cn("flex shrink-0 items-center gap-1 tabular-nums", asks && "text-warn")}>
          {asks && <StatusMark status="needsYou" />}{formatNumber(count)}</span>}
        <ChevronRight aria-hidden="true" className={cn("ml-auto size-3.5 shrink-0 transition-transform", !closed && "rotate-90")} />
      </CollapsibleTrigger>
    </h3>
    <CollapsibleContent>{children}</CollapsibleContent>
  </Collapsible>;
}
