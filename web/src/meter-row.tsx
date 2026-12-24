import type { ReactNode } from "react";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";

/**
 * One measure in the sidebar: its name, a quiet detail and the number on one
 * line, over a hairline bar. `mark` (0 to 100) is a tick on the bar: how far
 * the window itself has run, so a bar past it is being used faster than time.
 */
export function MeterRow({ name, detail, value, percent, tone, mark, label, title, compact }: {
  name: ReactNode; detail?: ReactNode; value: string;
  /** No bar without one. */
  percent?: number;
  tone?: "warn" | "destructive"; mark?: number; label: string;
  /** The exact figures behind the row: its hover title, and read out after it. */
  title?: string; compact?: boolean;
}) {
  return <div data-meter-row="" title={title}>
    <div className={cn("flex items-baseline justify-between gap-2 text-[13px]", compact && "text-[12px]")}>
      <span className="min-w-0 truncate" title={typeof name === "string" ? name : undefined}>{name}</span>
      <span className="flex shrink-0 items-baseline gap-2 tabular-nums">
        {detail && <span className="text-[12px] text-muted-foreground">{detail}</span>}
        <span className={cn(tone && "font-medium", tone === "warn" && "text-warn", tone === "destructive" && "text-destructive")}>{value}</span>
      </span>
      {title && <span className="sr-only">{title}</span>}
    </div>
    {percent !== undefined && <div className="relative mt-2">
      <Progress max={100} value={Math.min(100, Math.max(0, percent))} aria-label={label}
        className={cn("h-[3px] bg-foreground/[0.09]", tone === "warn" && "[&>[data-slot=progress-indicator]]:bg-warn", tone === "destructive" && "[&>[data-slot=progress-indicator]]:bg-destructive")} />
      {mark !== undefined && <span data-meter-mark="" aria-hidden="true" style={{ left: `${mark}%` }}
        className="absolute -top-[3px] -bottom-[3px] w-[1.5px] -translate-x-1/2 rounded-full bg-foreground/50" />}
    </div>}
  </div>;
}
